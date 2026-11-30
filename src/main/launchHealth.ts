/**
 * The main-process entry (out/main/index.js). It counts this launch before loading the app, because a
 * bundle's external imports, node-pty among them, are evaluated before any of its own code runs. A build
 * whose native module fails to load would otherwise never be counted, and so never rolled back. The
 * app itself (index.ts) loads only once the launch is counted, and only when nothing rolled back.
 * Electron emits `ready` only after this entry's top-level await settles, so the app's pre-ready setup
 * still runs before `ready`.
 */
import { runLaunchHealth } from './selfInstall'

if (runLaunchHealth() === 'continue') await import('./index')
