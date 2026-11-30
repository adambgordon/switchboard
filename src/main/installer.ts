/**
 * Installer CLI, run by scripts/setup.mjs under plain node after packaging:
 *
 *   node out/main/installer.js <install|stage> --app <path to the built .app>
 *
 * Installs the bundle to /Applications (or ~/Applications when /Applications isn't writable). When the
 * installed copy is running, it stages beside it instead, and the running app applies it when it quits.
 * Prints `INSTALLED <path>`, `STAGED <path>`, or `CURRENT <path>` (the running install is already this
 * commit, so there is nothing to stage) and exits 0, or exits 40 on any failure. It never replaces a
 * bundle at the install path whose bundle identifier isn't this app's.
 */
import { existsSync, mkdirSync } from 'node:fs'
import { decideInstall, installLayout, nextSlot } from './install-core'
import { foreignTarget, installBundle, readBuildInfo, repairTarget, resolveInstallDir, stageBundle, targetRunning } from './install-fs'

function run(argv: string[]): void {
  const [mode] = argv
  const appIdx = argv.indexOf('--app')
  const src = appIdx >= 0 ? argv[appIdx + 1] : undefined
  if ((mode !== 'install' && mode !== 'stage') || !src) {
    throw new Error('usage: installer.js <install|stage> --app <path>')
  }
  const info = readBuildInfo(src)
  if (!info) throw new Error(`${src} has no build-info.json`)

  const dir = resolveInstallDir(info.productName)
  mkdirSync(dir, { recursive: true })
  const l = installLayout(dir, info.productName)
  if (repairTarget(l)) console.log(`Repaired ${l.app}`)

  const targetExists = existsSync(l.app)
  const decision = decideInstall({
    sha: info.sha,
    stageRequested: mode === 'stage',
    targetExists,
    targetForeign: foreignTarget(l, info.appId),
    targetRunning: targetExists && targetRunning(l),
    targetInfo: targetExists ? readBuildInfo(l.app) : null
  })
  if (decision === 'foreign') {
    throw new Error(`${l.app} is a different app. Move it out of ${dir}, then run setup again.`)
  }
  if (decision === 'current') {
    console.log(`CURRENT ${l.app}`)
    return
  }
  if (decision === 'stage') {
    stageBundle(src, l)
    console.log(`STAGED ${nextSlot(l, info.sha)}`)
    return
  }
  installBundle(src, l, { keepOutgoing: decision === 'replace-running' })
  console.log(`INSTALLED ${l.app}`)
}

try {
  run(process.argv.slice(2))
} catch (e) {
  console.error(`Install failed: ${e instanceof Error ? e.message : String(e)}`)
  process.exit(40)
}
