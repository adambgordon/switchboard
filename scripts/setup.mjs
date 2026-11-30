// One-shot setup: from a fresh clone to an installed Switchboard.app.
// Installs dependencies, rebuilds the node-pty native module for Electron's ABI,
// packages the macOS app, then installs it to /Applications (or ~/Applications).
// When the installed app is running, the new build is staged instead and applies
// when the app quits. Run with `npm run setup`; the app's updater runs it with
// `--stage`.
// Uses only Node built-ins, so it works on a fresh clone before `npm install`.
//
// Exit codes: 30-32 a build step failed, 40 the install failed, 50 another build
// is running in this clone.
import { execFileSync, execSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

const projectDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const stage = process.argv.includes('--stage')

// macOS only — the app is macOS-first and the packaging target is mac.
if (process.platform !== 'darwin') {
  console.error('✗ Switchboard is macOS-only; setup must run on macOS.')
  process.exit(1)
}

// Preflight: node-pty compiles native code, which needs the Xcode Command Line Tools.
// Fail fast with the exact fix rather than deep inside a compiler error.
try {
  execSync('xcode-select -p', { stdio: 'ignore' })
} catch {
  console.error('✗ Xcode Command Line Tools are required to build node-pty.')
  console.error('  Install them, then re-run `npm run setup`:\n')
  console.error('      xcode-select --install\n')
  process.exit(1)
}

// The build lock serializes builds in this clone and is held until the installer
// has finished copying. It stays behind when a build fails or is stopped, which
// also tells a launching copy that dist/ may be partial.
const lockPath = join(projectDir, '.switchboard-build.json')
// A stopped build's lock keeps its pid, which the system can later give to an
// unrelated process, so the holder counts only while that pid still runs setup.mjs.
// ps exits nonzero for a pid that is gone.
const runsSetup = (pid) => {
  try {
    const command = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    })
    return command.includes('setup.mjs')
  } catch {
    return false
  }
}
const lockHolder = () => {
  let pid
  try {
    pid = JSON.parse(readFileSync(lockPath, 'utf8')).pid
  } catch {
    return null
  }
  if (!Number.isInteger(pid) || pid === process.pid) return null
  return runsSetup(pid) ? pid : null
}
const holder = lockHolder()
if (holder !== null) {
  console.error(`✗ Another Switchboard build is running in this folder (pid ${holder}).`)
  console.error('  Wait for it to finish, then re-run `npm run setup`.')
  process.exit(50)
}
// The installed app identifies its build, and updates itself, by commit, so it must come from a clone.
// A .git entry here (a directory, or a file in a linked worktree) rules out a copy inside another repo.
let headSha = null
try {
  if (!existsSync(join(projectDir, '.git'))) throw new Error('not a clone')
  headSha = execSync('git rev-parse HEAD', { cwd: projectDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
} catch {
  console.error('✗ Setup must run in a git clone of Switchboard, not a downloaded copy of its files.')
  console.error('  Clone the repository, then run `npm run setup` there.')
  process.exit(1)
}
writeFileSync(lockPath, JSON.stringify({ pid: process.pid, sha: headSha, startedAt: new Date().toISOString() }) + '\n')

const step = (label, cmd, code) => {
  console.log(`\n▸ ${label}…`)
  try {
    execSync(cmd, { cwd: projectDir, stdio: 'inherit' })
  } catch {
    console.error(`\n✗ Setup failed during: ${label}`)
    console.error('  See the output above, fix the issue, and re-run `npm run setup`.')
    process.exit(code)
  }
}

step('Installing dependencies', 'npm install', 30)
step('Rebuilding node-pty for Electron', 'npm run rebuild', 31)
step('Packaging the macOS app', 'npm run package', 32)

// electron-builder emits dist/mac/ (Intel) or dist/mac-arm64/ (Apple Silicon). An
// older build for the other architecture can sit beside it, so take the newest.
const { productName } = JSON.parse(readFileSync(join(projectDir, 'package.json'), 'utf8')).build
const appName = `${productName}.app`
const distDir = join(projectDir, 'dist')
const macDir = existsSync(distDir)
  ? readdirSync(distDir)
      .filter((d) => d.startsWith('mac') && existsSync(join(distDir, d, appName)))
      .sort((a, b) => statSync(join(distDir, b, appName)).mtimeMs - statSync(join(distDir, a, appName)).mtimeMs)[0]
  : undefined
if (!macDir) {
  console.error(`\n✗ Built the app, but could not find dist/mac*/${appName} —`)
  console.error('  check the electron-builder output above.')
  process.exit(32)
}
const appPath = join(distDir, macDir, appName)

console.log(`\n▸ ${stage ? 'Staging' : 'Installing'} the app…`)
let result
try {
  result = execFileSync(
    process.execPath,
    [join(projectDir, 'out', 'main', 'installer.js'), stage ? 'stage' : 'install', '--app', appPath],
    { cwd: projectDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }
  )
} catch (e) {
  rmSync(lockPath, { force: true })
  if (e?.stdout) process.stdout.write(e.stdout)
  console.error('\n✗ Setup failed during: Installing the app')
  console.error('  See the output above, fix the issue, and re-run `npm run setup`.')
  process.exit(40)
}
rmSync(lockPath, { force: true })
process.stdout.write(result)
const installed = /^INSTALLED (.+)$/m.exec(result)?.[1]
const staged = /^STAGED (.+)$/m.exec(result)?.[1]
const current = /^CURRENT (.+)$/m.exec(result)?.[1]

console.log('\n✓ Setup complete.\n')
if (installed) {
  console.log(`  Installed: ${installed}\n`)
  console.log('  Open the app — run:\n')
  console.log(`      open "${installed}"\n`)
  console.log('  Then use it like a normal Mac app: add it to your Dock like any other app.')
} else if (staged) {
  console.log('  Switchboard is running. The update applies when you quit it.\n')
} else if (current) {
  console.log('  Switchboard is running this version already, so nothing was installed.')
  console.log('  To reinstall it, quit Switchboard, then run `npm run setup` again.\n')
}
console.log('  Switchboard updates itself from here on. Re-run `npm run setup` any time to rebuild.')
console.log('  Note: Switchboard drives the `claude` CLI — make sure Claude Code is installed.')
