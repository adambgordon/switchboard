/**
 * The main-process entry (out/main/index.js). It counts this launch before loading the app, because a
 * bundle's external imports, node-pty among them, are evaluated before any of its own code runs. A build
 * whose native module fails to load would otherwise never be counted, and so never rolled back. The
 * app itself (index.ts) loads only once the launch is counted, and only when nothing rolled back.
 * Electron emits `ready` only after this entry's top-level await settles, so the app's pre-ready setup
 * still runs before `ready`.
 */
import { app } from 'electron'
import { installContext, runLaunchHealth } from './selfInstall'

if (runLaunchHealth() === 'continue') {
  const context = installContext()
  let earlyClick: string | null = null
  let receive = (url: string): void => { earlyClick = url }
  if (process.platform === 'darwin' && context.installed && context.info && !process.env.SWITCHBOARD_SMOKE) {
    const prefix = context.info.appId.toLowerCase() + '.notification://'
    // LaunchServices may deliver the opening URL before Electron's ready event or the first window.
    app.on('open-url', (event, url) => {
      if (url.length <= 256 && url.startsWith(prefix)) {
        event.preventDefault()
        receive(url)
      }
    })
  }
  const application = await import('./index')
  receive = application.receiveNotificationUrl
  if (earlyClick) receive(earlyClick)
}
