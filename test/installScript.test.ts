import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Runs the real install.sh with /bin/sh, fed on stdin as `curl … | sh` does, against stand-ins for every
 * command it uses to change the machine: xcode-select, sleep, git, node, npm, brew and nvm. Each one
 * appends its arguments to a log, so a test reads what the installer did and in what order. PATH holds
 * only the stand-ins and the system folders, which have no node, npm or brew of their own.
 */

const script = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'install.sh')
const REPO = 'https://github.com/adambgordon/switchboard.git'

let root: string
let bin: string
let home: string
let state: string

const stub = (name: string, body: string): void => {
  const prelude = ['#!/bin/sh', 'log() { printf \'%s\\n\' "$*" >> "$STUB_STATE/calls.log"; }'].join('\n')
  writeFileSync(join(bin, name), `${prelude}\n${body}\n`)
  chmodSync(join(bin, name), 0o755)
}

/** The Node version `node --version` reports, or none, as if Node weren't installed. */
const setNode = (version: string | null): void => {
  if (version === null) rmSync(join(state, 'node-version'), { force: true })
  else writeFileSync(join(state, 'node-version'), `${version}\n`)
}
const setCommandLineTools = (installed: boolean): void => {
  if (installed) writeFileSync(join(state, 'clt'), '')
  else rmSync(join(state, 'clt'), { force: true })
}

// Homebrew installs a formula as keg-only: its node lands in the formula's own prefix, which isn't on
// PATH, so the installer only finds it through `brew --prefix`.
const addBrew = (installs = '26.0.0'): void =>
  stub(
    'brew',
    [
      'log "brew $*"',
      'keg="$STUB_STATE/Homebrew Kegs/$2"',
      'case "$1" in',
      `  install) [ ! -e "$STUB_STATE/brew-fails" ] || exit 1; mkdir -p "$keg/bin"; printf '#!/bin/sh\\necho v${installs}\\n' > "$keg/bin/node"; chmod +x "$keg/bin/node";;`,
      '  --prefix) [ -d "$keg" ] || exit 1; echo "$keg";;',
      'esac'
    ].join('\n')
  )
const keg = (formula: string): string => join(state, 'Homebrew Kegs', formula)

// nvm is a shell function that nvm.sh defines. `nvm install` reads .nvmrc in the current folder.
const addNvm = (nvmDir = join(home, '.nvm')): void => {
  mkdirSync(nvmDir, { recursive: true })
  writeFileSync(
    join(nvmDir, 'nvm.sh'),
    [
      'printf \'source nvm.sh\\n\' >> "$STUB_STATE/calls.log"',
      'nvm() {',
      '  printf \'nvm %s in %s\\n\' "$*" "$PWD" >> "$STUB_STATE/calls.log"',
      '  [ "$1" = install ] && printf \'%s.0.0\\n\' "$(cat .nvmrc)" > "$STUB_STATE/node-version"',
      '}'
    ].join('\n') + '\n'
  )
}

/**
 * An existing clone, as a previous run of the installer leaves it, or a checkout of another project. A
 * linked worktree's .git is a file naming the main clone's git directory.
 */
const makeClone = (dir: string, name = 'switchboard', worktree = false): void => {
  if (worktree) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '.git'), 'gitdir: /Users/example/src/switchboard/.git/worktrees/main\n')
  } else {
    mkdirSync(join(dir, '.git'), { recursive: true })
  }
  writeFileSync(join(dir, '.nvmrc'), '26\n')
  writeFileSync(join(dir, 'package.json'), `{\n  "name": "${name}",\n  "version": "1.0.0"\n}\n`)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'install-script-'))
  bin = join(root, 'bin')
  home = join(root, 'home')
  state = join(root, 'state')
  for (const d of [bin, home, state]) mkdirSync(d)
  stub(
    'xcode-select',
    [
      'log "xcode-select $*"',
      'case "$1" in',
      '  -p) [ -e "$STUB_STATE/clt" ] || exit 2; echo /Library/Developer/CommandLineTools;;',
      '  --install) [ ! -e "$STUB_STATE/clt-request-fails" ] || { echo \'xcode-select: error: request failed\' >&2; exit 1; };;',
      'esac',
      'exit 0'
    ].join('\n')
  )
  // The tools finish installing during the second wait, so a single wait isn't enough.
  stub(
    'sleep',
    'log "sleep $*"\nn=$(($(cat "$STUB_STATE/sleeps" 2>/dev/null || echo 0) + 1))\necho "$n" > "$STUB_STATE/sleeps"\n[ "$n" -lt 2 ] || : > "$STUB_STATE/clt"'
  )
  stub(
    'git',
    [
      'log "git $*"',
      'for last; do :; done',
      'case "$1" in',
      '  clone) [ ! -e "$STUB_STATE/clone-fails" ] || exit 128; mkdir -p "$last/.git"; printf \'26\\n\' > "$last/.nvmrc";;',
      '  -C) [ ! -e "$STUB_STATE/$3-fails" ] || exit 1;;',
      'esac'
    ].join('\n')
  )
  stub('node', '[ -e "$STUB_STATE/node-version" ] || exit 127\n[ "$1" = --version ] && printf \'v%s\\n\' "$(cat "$STUB_STATE/node-version")"\nexit 0')
  // Setup runs, and records, whichever node is first on PATH.
  stub(
    'npm',
    'v=$(node --version)\nlog "npm $* in $PWD with node ${v#v} from $(command -v node)"\n[ ! -e "$STUB_STATE/setup-fails" ] || exit 32'
  )
  setCommandLineTools(true)
  setNode('26.1.0')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  PATH: `${bin}:/usr/bin:/bin`,
  HOME: home,
  STUB_STATE: state,
  ...extra
})

const install = (extra: Record<string, string> = {}, text = readFileSync(script, 'utf8')) => {
  const r = spawnSync('/bin/sh', [], { input: text, env: env(extra), cwd: root, encoding: 'utf8' })
  return { status: r.status, out: r.stdout, err: r.stderr }
}
const calls = (): string[] => {
  const file = join(state, 'calls.log')
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : []
}
const ranSetup = (): boolean => calls().some((c) => c.startsWith('npm '))

describe('install.sh', () => {
  const clone = (): string => join(home, '.switchboard')
  const setupIn = (dir: string, version: string, node = join(bin, 'node')): string =>
    `npm run setup in ${dir} with node ${version} from ${node}`

  it('stops on anything but macOS, before running anything', () => {
    stub('uname', 'log "uname $*"\necho Linux')
    const r = install()
    expect(r.status).toBe(1)
    expect(r.err).toContain('macOS-only')
    expect(calls()).toEqual(['uname -s'])
  })

  it('waits for the Command Line Tools to finish installing before it clones', () => {
    setCommandLineTools(false)
    expect(install().status).toBe(0)
    expect(calls().filter((c) => c !== 'xcode-select -p')).toEqual([
      'xcode-select --install',
      'sleep 5',
      'sleep 5',
      `git clone -q ${REPO} ${clone()}`,
      setupIn(clone(), '26.1.0')
    ])
  })

  it('stops, showing why, when the Command Line Tools install cannot start', () => {
    setCommandLineTools(false)
    writeFileSync(join(state, 'clt-request-fails'), '')
    const r = install()
    expect(r.status).toBe(1)
    expect(r.err).toContain('xcode-select: error: request failed')
    expect(r.err).toContain('Could not start installing the Command Line Tools')
    expect(calls().filter((c) => c !== 'xcode-select -p')).toEqual(['xcode-select --install'])
  })

  it('clones into ~/.switchboard by default, then runs setup there', () => {
    const r = install()
    expect(r.status).toBe(0)
    expect(calls()).toEqual([
      'xcode-select -p',
      `git clone -q ${REPO} ${clone()}`,
      setupIn(clone(), '26.1.0')
    ])
  })

  it('clones into SWITCHBOARD_DIR when it is set', () => {
    const dir = join(root, 'My Apps', 'switchboard')
    expect(install({ SWITCHBOARD_DIR: dir }).status).toBe(0)
    expect(calls()).toContain(`git clone -q ${REPO} ${dir}`)
    expect(calls()).toContain(setupIn(dir, '26.1.0'))
    expect(existsSync(clone())).toBe(false)
  })

  it('stops when the clone fails', () => {
    writeFileSync(join(state, 'clone-fails'), '')
    const r = install()
    expect(r.status).toBe(1)
    expect(r.err).toContain(`Could not clone ${REPO}`)
    expect(ranSetup()).toBe(false)
  })

  it('fast-forwards an existing clone, a linked worktree included, rather than cloning again', () => {
    makeClone(clone(), 'switchboard', true)
    expect(install().status).toBe(0)
    expect(calls()).toEqual([
      'xcode-select -p',
      `git -C ${clone()} fetch -q`,
      `git -C ${clone()} merge -q --ff-only --no-overwrite-ignore @{upstream}`,
      setupIn(clone(), '26.1.0')
    ])
  })

  it.each(['fetch', 'merge'])('stops when the existing clone cannot update because the %s fails', (step) => {
    makeClone(clone())
    writeFileSync(join(state, `${step}-fails`), '')
    const r = install()
    expect(r.status).toBe(1)
    expect(r.err).toContain(`Could not update ${clone()}`)
    expect(calls().some((c) => c.startsWith(`git -C ${clone()} ${step} `))).toBe(true)
    expect(ranSetup()).toBe(false)
  })

  it('leaves a checkout of another project alone and stops', () => {
    makeClone(clone(), 'some-other-app')
    const r = install()
    expect(r.status).toBe(1)
    expect(r.err).toContain(`${clone()} exists but is not a clone`)
    expect(calls()).toEqual(['xcode-select -p'])
  })

  it('leaves a folder that is not a clone alone and stops', () => {
    mkdirSync(clone())
    writeFileSync(join(clone(), 'notes.txt'), 'mine\n')
    // Switchboard's files without a clone of their own, such as a copy inside another repository.
    writeFileSync(join(clone(), 'package.json'), '{\n  "name": "switchboard"\n}\n')
    const r = install()
    expect(r.status).toBe(1)
    expect(r.err).toContain(`${clone()} exists but is not a clone`)
    expect(calls()).toEqual(['xcode-select -p'])
    expect(readdirSync(clone()).sort()).toEqual(['notes.txt', 'package.json'])
  })

  it.each(['26.0.0', '26.9.2'])('uses an installed Node %s, the major .nvmrc names', (version) => {
    setNode(version)
    addNvm()
    addBrew()
    expect(install().status).toBe(0)
    expect(calls().some((c) => c.startsWith('nvm') || c.startsWith('brew') || c === 'source nvm.sh')).toBe(false)
    expect(calls()).toContain(setupIn(clone(), version))
  })

  it.each([
    ['in ~/.nvm', '24.2.0', null],
    ['in NVM_DIR', '24.2.0', 'nvm-home'],
    ['in ~/.nvm', '27.3.0', null]
  ])('installs Node with nvm %s when Node is %s, in preference to Homebrew', (_where, installed, custom) => {
    setNode(installed)
    const nvmDir = custom ? join(root, custom) : join(home, '.nvm')
    addNvm(nvmDir)
    addBrew()
    expect(install(custom ? { NVM_DIR: nvmDir } : {}).status).toBe(0)
    expect(calls()).toEqual([
      'xcode-select -p',
      `git clone -q ${REPO} ${clone()}`,
      'source nvm.sh',
      `nvm install in ${clone()}`,
      setupIn(clone(), '26.0.0')
    ])
  })

  it.each([
    ['missing', null],
    ['too old', '24.2.0'],
    ['too new', '27.3.0']
  ])('installs the pinned Node with Homebrew when Node is %s and there is no nvm', (_why, installed) => {
    setNode(installed)
    addBrew()
    expect(install().status).toBe(0)
    expect(calls()).toEqual([
      'xcode-select -p',
      `git clone -q ${REPO} ${clone()}`,
      'brew install node@26',
      'brew --prefix node@26',
      setupIn(clone(), '26.0.0', join(keg('node@26'), 'bin', 'node'))
    ])
  })

  it.each([
    ['too old', '24.2.0'],
    ['too new', '27.3.0']
  ])('stops with the commands to run when Node is %s and there is neither nvm nor Homebrew', (_why, installed) => {
    setNode(installed)
    const r = install()
    expect(r.status).toBe(1)
    expect(r.err).toContain('needs Node 26.')
    expect(r.err).toContain('/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"')
    expect(r.err).toContain('https://nodejs.org')
    expect(ranSetup()).toBe(false)
  })

  it('installs whichever major .nvmrc names with Homebrew', () => {
    makeClone(clone())
    writeFileSync(join(clone(), '.nvmrc'), '24\n')
    // Node 26 is on PATH, so only a check that reads .nvmrc goes on to install anything.
    setNode('26.1.0')
    addBrew('24.3.0')
    expect(install().status).toBe(0)
    expect(calls().filter((c) => c.startsWith('brew ') || c.startsWith('npm '))).toEqual([
      'brew install node@24',
      'brew --prefix node@24',
      setupIn(clone(), '24.3.0', join(keg('node@24'), 'bin', 'node'))
    ])
  })

  it("fails with setup's own exit status when setup fails", () => {
    writeFileSync(join(state, 'setup-fails'), '')
    expect(install().status).toBe(32)
    expect(ranSetup()).toBe(true)
  })

  it('stops when the Node it installed is still not the pinned major', () => {
    setNode(null)
    addBrew('25.4.0')
    const r = install()
    expect(r.status).toBe(1)
    expect(calls()).toContain('brew install node@26')
    expect(ranSetup()).toBe(false)
  })

  it('stops when Homebrew cannot install the pinned Node', () => {
    setNode(null)
    addBrew()
    writeFileSync(join(state, 'brew-fails'), '')
    const r = install()
    expect(r.status).toBe(1)
    expect(r.err).toContain('Homebrew could not install node@26')
    expect(ranSetup()).toBe(false)
  })

  it('stops when .nvmrc does not name a Node major', () => {
    makeClone(clone())
    writeFileSync(join(clone(), '.nvmrc'), 'lts/*\n')
    addNvm()
    addBrew()
    const r = install()
    expect(r.status).toBe(1)
    expect(r.err).toContain('.nvmrc')
    expect(r.err).toContain('should name a Node major version')
    expect(calls().some((c) => c.startsWith('nvm') || c.startsWith('brew') || c === 'source nvm.sh')).toBe(false)
    expect(ranSetup()).toBe(false)
  })

  it('runs nothing from a download cut short', () => {
    const lines = readFileSync(script, 'utf8').trimEnd().split('\n')
    // Every prefix that stops before the last line, which is the only one that runs anything.
    const last = lines.length - 1
    for (let n = 1; n <= last; n++) {
      install({}, lines.slice(0, n).join('\n') + '\n')
      expect(calls(), `first ${n} lines`).toEqual([])
    }
    expect(install({}, lines.slice(0, last + 1).join('\n') + '\n').status).toBe(0)
    expect(ranSetup()).toBe(true)
  })
})
