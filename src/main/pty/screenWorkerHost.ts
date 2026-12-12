/// <reference types="electron-vite/node" />
/**
 * Where the screen-mirror worker is created. electron-vite bundles `screenWorker.ts` as its own
 * worker entry through the `?nodeWorker` import, so this is the one module that knows about the
 * bundler for it; ScreenMirror takes a `spawn` function.
 */

import createScreenWorker from './screenWorker?nodeWorker'
import type { ScreenWorkerLike } from './screenMirror'

export function spawnScreenWorker(): ScreenWorkerLike {
  return createScreenWorker({}) as unknown as ScreenWorkerLike
}
