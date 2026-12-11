import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bootCommandFor } from '../src/main/pty/bootCommand'
import { ZSH_SHIM_ZSHENV, ensureZshShim, historyShimEnv } from '../src/main/pty/shellHistory'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sb-shell-history-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('historyShimEnv', () => {
  const dir = '/Users/example/Library/Application Support/Switchboard/zsh'

  it('adds nothing for a shell other than zsh', () => {
    expect(historyShimEnv('/bin/bash', {}, 'claude', dir)).toEqual({})
    expect(historyShimEnv('/usr/local/bin/fish', {}, 'claude', dir)).toEqual({})
  })

  it('adds nothing without a shim to point at', () => {
    expect(historyShimEnv('/bin/zsh', {}, 'claude', null)).toEqual({})
  })

  it('recognizes zsh wherever it is installed, and carries the exact boot line', () => {
    expect(historyShimEnv('/opt/homebrew/bin/zsh', {}, "claude --resume 'x y'", dir)).toEqual({
      ZDOTDIR: dir,
      SWITCHBOARD_BOOT_LINE: "claude --resume 'x y'"
    })
  })

  it('passes the user ZDOTDIR through, an empty one included', () => {
    expect(historyShimEnv('/bin/zsh', { ZDOTDIR: '/Users/example/.config/zsh' }, 'c', dir))
      .toMatchObject({ SWITCHBOARD_ORIG_ZDOTDIR: '/Users/example/.config/zsh' })
    expect(historyShimEnv('/bin/zsh', { ZDOTDIR: '' }, 'c', dir)).toEqual({
      ZDOTDIR: dir,
      SWITCHBOARD_BOOT_LINE: 'c',
      SWITCHBOARD_ORIG_ZDOTDIR: ''
    })
  })
})

describe('ensureZshShim', () => {
  it('writes the shim and leaves no temporary file behind', () => {
    const dir = join(root, 'a', 'zsh')
    expect(ensureZshShim(dir)).toBe(true)
    expect(readFileSync(join(dir, '.zshenv'), 'utf8')).toBe(ZSH_SHIM_ZSHENV)
    expect(readdirSync(dir)).toEqual(['.zshenv'])
  })

  it('leaves a current shim untouched', () => {
    const dir = join(root, 'zsh')
    ensureZshShim(dir)
    const old = new Date('2001-01-01T00:00:00Z')
    utimesSync(join(dir, '.zshenv'), old, old)
    expect(ensureZshShim(dir)).toBe(true)
    expect(statSync(join(dir, '.zshenv')).mtimeMs).toBe(old.getTime())
  })

  it('replaces a stale shim', () => {
    const dir = join(root, 'zsh')
    mkdirSync(dir)
    writeFileSync(join(dir, '.zshenv'), '# an older shim\n')
    expect(ensureZshShim(dir)).toBe(true)
    expect(readFileSync(join(dir, '.zshenv'), 'utf8')).toBe(ZSH_SHIM_ZSHENV)
  })

  it('reports failure when the directory cannot exist', () => {
    const dir = join(root, 'zsh')
    writeFileSync(dir, 'a file, not a directory')
    expect(ensureZshShim(dir)).toBe(false)
  })

  it('reports failure when the shim cannot be put in place, and leaves no temporary file', () => {
    const dir = join(root, 'zsh')
    mkdirSync(join(dir, '.zshenv'), { recursive: true })
    expect(ensureZshShim(dir)).toBe(false)
    expect(readdirSync(dir)).toEqual(['.zshenv'])
  })
})

/**
 * Runs a real `/bin/zsh -l -i` with lines on stdin, a HOME made for the test and the shim written by
 * `ensureZshShim`, then reads the history files the shell left behind. The behavior lives in zsh's own
 * startup order and history hooks, so nothing short of a real shell can show it. Every path the shell
 * can write to is inside the test's temporary directory.
 */
describe.skipIf(!existsSync('/bin/zsh'))('the zsh shim in a real shell', () => {
  const BOOT = 'print -r -- boot-line-ran'
  const AFTER = 'print -r -- user-line-ran'
  const PROBE =
    'print -r -- "MARKS env=${SB_ENV-0} profile=${SB_PROFILE-0} rc=${SB_RC-0} login=${SB_LOGIN-0}' +
    ' zdotdir=${ZDOTDIR-unset} leaked=$(env | grep -c \'^SWITCHBOARD_\')"'

  let home: string
  let shim: string
  /** The last run's stderr, where zsh reports a startup file it could not read. */
  let stderr: string

  beforeEach(() => {
    home = join(root, 'home')
    // A space, as in the real `Application Support` location.
    shim = join(root, 'App Data', 'zsh')
    mkdirSync(join(home, 'bin'), { recursive: true })
    expect(ensureZshShim(shim)).toBe(true)
  })

  /** The four user startup files, each setting a marker, in `dir`. */
  const userFiles = (dir: string, extra: { env?: string; rc?: string } = {}): void => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '.zshenv'), `export SB_ENV=1\n${extra.env ?? ''}`)
    writeFileSync(join(dir, '.zprofile'), 'export SB_PROFILE=1\nexport PATH="$HOME/bin:$PATH"\n')
    writeFileSync(join(dir, '.zshrc'), `export SB_RC=1\n${extra.rc ?? ''}`)
    writeFileSync(join(dir, '.zlogin'), 'export SB_LOGIN=1\n')
  }

  const run = (lines: string[], bootLine: string, baseEnv: NodeJS.ProcessEnv = {}): string => {
    const env = {
      HOME: home,
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      TERM: 'dumb',
      SHELL: '/bin/zsh',
      SWITCHBOARD: '1',
      ...baseEnv,
      ...historyShimEnv('/bin/zsh', baseEnv, bootLine, shim)
    }
    const result = spawnSync('/bin/zsh', ['-l', '-i'], {
      cwd: home,
      env,
      input: [...lines, 'exit', ''].join('\n'),
      encoding: 'utf8',
      timeout: 15_000
    })
    expect(result.error).toBeUndefined()
    stderr = result.stderr
    return result.stdout
  }

  /** A history file's commands, with any extended-format `: <time>:<elapsed>;` prefix removed. */
  const history = (file: string): string[] =>
    existsSync(file)
      ? readFileSync(file, 'utf8')
          .split('\n')
          .filter((line) => line !== '')
          .map((line) => line.replace(/^: \d+:\d+;/, ''))
      : []

  const marks = (stdout: string): string | undefined =>
    stdout.split('\n').find((line) => line.startsWith('MARKS '))

  it('keeps the boot line out of history and records the next line', () => {
    userFiles(home)
    const out = run([BOOT, AFTER], BOOT)
    expect(out).toContain('boot-line-ran')
    const lines = history(join(home, '.zsh_history'))
    expect(lines).not.toContain(BOOT)
    expect(lines).toContain(AFTER)
    expect(readdirSync(shim)).toEqual(['.zshenv'])
  })

  it('starts quietly for a user with no .zshenv of their own', () => {
    userFiles(home)
    rmSync(join(home, '.zshenv'))
    const out = run([BOOT, PROBE], BOOT)
    expect(marks(out)).toBe('MARKS env=0 profile=1 rc=1 login=1 zdotdir=unset leaked=0')
    expect(stderr).not.toContain('.zshenv')
  })

  it('runs all four user startup files and leaves no Switchboard variable behind', () => {
    userFiles(home)
    const out = run([BOOT, PROBE], BOOT)
    expect(marks(out)).toBe('MARKS env=1 profile=1 rc=1 login=1 zdotdir=unset leaked=0')
  })

  it('follows a user .zshenv that moves ZDOTDIR, history included', () => {
    const moved = join(home, '.config', 'zsh')
    userFiles(moved)
    rmSync(join(moved, '.zshenv'))
    writeFileSync(join(home, '.zshenv'), 'export SB_ENV=1\nexport ZDOTDIR=$HOME/.config/zsh\n')
    const out = run([BOOT, AFTER, PROBE], BOOT)
    expect(marks(out)).toBe(`MARKS env=1 profile=1 rc=1 login=1 zdotdir=${moved} leaked=0`)
    const lines = history(join(moved, '.zsh_history'))
    expect(lines).not.toContain(BOOT)
    expect(lines).toContain(AFTER)
    expect(existsSync(join(home, '.zsh_history'))).toBe(false)
  })

  it('restores a ZDOTDIR Switchboard itself was started with', () => {
    const own = join(root, 'own zdotdir')
    userFiles(own)
    const out = run([BOOT, AFTER, PROBE], BOOT, { ZDOTDIR: own })
    expect(marks(out)).toBe(`MARKS env=1 profile=1 rc=1 login=1 zdotdir=${own} leaked=0`)
    const lines = history(join(own, '.zsh_history'))
    expect(lines).not.toContain(BOOT)
    expect(lines).toContain(AFTER)
  })

  it('treats an empty ZDOTDIR as zsh does, not as unset', () => {
    // zsh reads its startup files from `/` when ZDOTDIR is empty, so the user's HOME files stay unread.
    userFiles(home)
    const out = run([BOOT, PROBE], BOOT, { ZDOTDIR: '' })
    expect(marks(out)).toBe('MARKS env=0 profile=0 rc=0 login=0 zdotdir= leaked=0')
  })

  it('removes its hook without disturbing the user hooks, whatever their shell options', () => {
    // KSH_ARRAYS makes a bare `$array` mean its first element only, so the removal must not run under
    // the user's options.
    userFiles(home, {
      rc: [
        'setopt KSH_ARRAYS',
        'mine() { print -r -- "${1%$\'\\n\'}" >> $HOME/seen }',
        'zshaddhistory_functions+=(mine)',
        ''
      ].join('\n')
    })
    const hooks = 'print -r -- "HOOKS ${zshaddhistory_functions[*]}"'
    const out = run([BOOT, hooks, AFTER], BOOT)
    expect(out.split('\n')).toContain('HOOKS mine')
    expect(history(join(home, 'seen'))).toEqual([BOOT, hooks, AFTER, 'exit'])
    const lines = history(join(home, '.zsh_history'))
    expect(lines).not.toContain(BOOT)
    expect(lines).toContain(AFTER)
  })

  it("refuses the line without firing the user's ZERR trap, which still fires on a real failure", () => {
    userFiles(home, { rc: 'TRAPZERR() { print -r -- zerr-fired }\n' })
    const out = run([BOOT, AFTER, 'false'], BOOT)
    expect(out.split('\n').filter((line) => line === 'zerr-fired')).toHaveLength(1)
    expect(out.indexOf('zerr-fired')).toBeGreaterThan(out.indexOf('user-line-ran'))
    expect(history(join(home, '.zsh_history'))).not.toContain(BOOT)
  })

  it('drops only the first exact copy: a different line before it and a retyped one after are kept', () => {
    userFiles(home)
    const edited = `${BOOT}x`
    run([edited, BOOT, BOOT, AFTER], BOOT)
    expect(history(join(home, '.zsh_history'))).toEqual([edited, BOOT, AFTER, 'exit'])
  })

  // GLOB_SUBST makes an unquoted comparison read the line's brackets as a pattern, so only a literal
  // comparison matches it. HIST_ALLOW_CLOBBER makes zsh record the line's `2>` as `2>|`.
  it.each(['GLOB_SUBST', 'GLOB_SUBST HIST_ALLOW_CLOBBER'])('matches the real Codex boot line under %s', (opts) => {
    userFiles(home, { rc: `setopt ${opts}\n` })
    // A stand-in `codex` on the user's PATH, so the exact string Switchboard types can run.
    writeFileSync(join(home, 'bin', 'codex'), '#!/bin/sh\necho "codex-stand-in $*"\n')
    chmodSync(join(home, 'bin', 'codex'), 0o755)
    const id = '0198c7d2-1111-7222-8333-444455556666'
    const boot = bootCommandFor('codex', 'resume', id)
    // Exit before the boot line unless it would run the stand-in, so a startup regression can never
    // launch an installed Codex from a test.
    const out = run(['[[ $(command -v codex) == "$HOME/bin/codex" ]] || exit 1', boot, AFTER], boot)
    expect(out).toContain(`resume ${id}`)
    const lines = history(join(home, '.zsh_history'))
    expect(lines.some((line) => line.includes(id))).toBe(false)
    expect(lines).toContain(AFTER)
  })

  it('works with shared, incrementally appended history', () => {
    userFiles(home, { rc: 'setopt INC_APPEND_HISTORY SHARE_HISTORY\n' })
    run([BOOT, AFTER], BOOT)
    const lines = history(join(home, '.zsh_history'))
    expect(lines).not.toContain(BOOT)
    expect(lines).toContain(AFTER)
  })
})
