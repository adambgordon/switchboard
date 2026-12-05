import { afterEach, beforeEach, describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import {
  backgroundBuildScript,
  classifyClone,
  classifyRunExit,
  findRepoRootFrom,
  interpretRemoteSha,
  locateClone,
  parseFakeRun,
  parseFakeUpdate,
  shouldAutoBuild,
  viaLoginShell,
  volumeRootOf
} from '../src/main/updater-core'
import { checksOnOpen, updateAttention } from '../src/renderer/lib/updateAttention'

const here = dirname(fileURLToPath(import.meta.url)) // <repo>/test
const repoRoot = resolve(here, '..') // <repo> — has .git + package.json name "switchboard"

describe('findRepoRootFrom', () => {
  it('walks up to the switchboard repo root', () => {
    expect(findRepoRootFrom(here)).toBe(repoRoot)
  })

  it('returns null when the repo is beyond maxDepth', () => {
    // depth 1 only inspects `here` (test/), which lacks the repo markers; the root one level up is
    // never reached.
    expect(findRepoRootFrom(here, 1)).toBeNull()
  })

  it('returns null when no matching ancestor exists', () => {
    expect(findRepoRootFrom('/')).toBeNull()
  })
})

describe('interpretRemoteSha', () => {
  it('is current when the build SHA matches the remote tip', () => {
    expect(interpretRemoteSha('abc123def', 'abc123def')).toEqual({ status: 'current' })
  })

  it('matches by prefix (short vs full SHA), case-insensitively', () => {
    expect(interpretRemoteSha('abc123', 'abc123def4567')).toEqual({ status: 'current' })
    expect(interpretRemoteSha('ABC123', 'abc123')).toEqual({ status: 'current' })
  })

  it('is behind when the SHAs differ, and carries the remote tip', () => {
    expect(interpretRemoteSha('abc123', 'def456')).toEqual({ status: 'behind', sha: 'def456' })
  })

  it('is unknown when the remote SHA is empty', () => {
    expect(interpretRemoteSha('abc123', '')).toEqual({ status: 'unknown', reason: 'no remote sha' })
  })
})

describe('parseFakeUpdate', () => {
  it('returns null when unset / empty', () => {
    expect(parseFakeUpdate(undefined)).toBeNull()
    expect(parseFakeUpdate('')).toBeNull()
    expect(parseFakeUpdate('nonsense')).toBeNull()
  })

  it('parses current / behind / unknown[:reason]', () => {
    expect(parseFakeUpdate('current')).toEqual({ status: 'current' })
    expect(parseFakeUpdate('behind')).toEqual({ status: 'behind' })
    expect(parseFakeUpdate('behind:5')).toEqual({ status: 'behind' }) // trailing :N tolerated, ignored
    expect(parseFakeUpdate('unknown:offline')).toEqual({ status: 'unknown', reason: 'offline' })
    expect(parseFakeUpdate('unknown')).toEqual({ status: 'unknown', reason: 'forced' })
  })
})

describe('locateClone', () => {
  const none = { walkedUp: null, recorded: null, recordedIsRepo: false, volumeMounted: true }

  it('prefers the clone found by walking up over the recorded one', () => {
    expect(
      locateClone({ ...none, walkedUp: '/Users/example/src/switchboard', recorded: '/Users/example/old/switchboard', recordedIsRepo: true })
    ).toEqual({ kind: 'found', root: '/Users/example/src/switchboard' })
  })

  it('uses the recorded clone when walking up finds nothing', () => {
    expect(locateClone({ ...none, recorded: '/Users/example/src/switchboard', recordedIsRepo: true })).toEqual({
      kind: 'found',
      root: '/Users/example/src/switchboard'
    })
  })

  it('reports missing when nothing was recorded', () => {
    expect(locateClone({ ...none, volumeMounted: false })).toEqual({ kind: 'missing', path: null })
  })

  it('tells an unmounted volume apart from a moved clone', () => {
    expect(locateClone({ ...none, recorded: '/Volumes/External/switchboard', volumeMounted: false })).toEqual({
      kind: 'unavailable',
      path: '/Volumes/External/switchboard'
    })
    expect(locateClone({ ...none, recorded: '/Volumes/External/switchboard', volumeMounted: true })).toEqual({
      kind: 'missing',
      path: '/Volumes/External/switchboard'
    })
    expect(locateClone({ ...none, recorded: '/Users/example/src/switchboard', volumeMounted: false })).toEqual({
      kind: 'missing',
      path: '/Users/example/src/switchboard'
    })
  })

  it('volumeRootOf returns the mount point under /Volumes only', () => {
    expect(volumeRootOf('/Volumes/External/src/switchboard')).toBe('/Volumes/External')
    expect(volumeRootOf('/Users/example/Volumes/x')).toBeNull()
  })
})

describe('classifyClone', () => {
  const clean = { branch: 'main', porcelain: '', lockPid: null, lockAlive: false }

  it('allows a clean main with no live build lock', () => {
    expect(classifyClone(clean)).toEqual({ ok: true })
    expect(classifyClone({ ...clean, lockPid: 4242, lockAlive: false })).toEqual({ ok: true })
  })

  it('pauses on tracked changes, another branch, a detached HEAD or a live build', () => {
    expect(classifyClone({ ...clean, porcelain: ' M src/main/index.ts\n' })).toEqual({ ok: false, reason: 'dirty' })
    expect(classifyClone({ ...clean, branch: 'feature' })).toEqual({ ok: false, reason: 'off-main' })
    expect(classifyClone({ ...clean, branch: '' })).toEqual({ ok: false, reason: 'off-main' })
    expect(classifyClone({ ...clean, lockPid: 4242, lockAlive: true })).toEqual({ ok: false, reason: 'busy' })
  })
})

describe('classifyRunExit', () => {
  it('maps each build exit code', () => {
    expect(classifyRunExit(0, null)).toEqual({ phase: 'ready', suppress: false })
    expect(classifyRunExit(20, null)).toEqual({ phase: 'failed', reason: 'network', suppress: false })
    expect(classifyRunExit(30, null)).toEqual({ phase: 'failed', reason: 'build', suppress: true })
    expect(classifyRunExit(31, null)).toEqual({ phase: 'failed', reason: 'build', suppress: true })
    expect(classifyRunExit(32, null)).toEqual({ phase: 'failed', reason: 'build', suppress: true })
    expect(classifyRunExit(40, null)).toEqual({ phase: 'failed', reason: 'install', suppress: true })
    expect(classifyRunExit(50, null)).toEqual({ phase: 'blocked', reason: 'busy', suppress: false })
    expect(classifyRunExit(null, 'SIGTERM')).toEqual({ phase: 'idle', suppress: false })
  })

  it('suppresses a divergence but retries a held index lock', () => {
    expect(classifyRunExit(21, null)).toEqual({ phase: 'failed', reason: 'diverged', suppress: true })
    expect(classifyRunExit(22, null)).toEqual({ phase: 'failed', reason: 'git-busy', suppress: false })
  })

  it('suppresses a fast-forward that failed for any other reason', () => {
    expect(classifyRunExit(23, null)).toEqual({ phase: 'failed', reason: 'merge-blocked', suppress: true })
  })

  it('dots a divergence but not a held index lock or a lost network', () => {
    const dot = (code: number) => {
      const r = classifyRunExit(code, null)
      return updateAttention(r.phase, r.reason, { status: 'behind', sha: 'dddd' })
    }
    expect(dot(21)).toBe('action')
    expect(dot(22)).toBeNull()
    expect(dot(23)).toBe('action')
    expect(dot(20)).toBeNull()
    expect(dot(30)).toBe('action')
  })
})

describe('updateAttention', () => {
  const behind = { status: 'behind' as const, sha: 'dddd' }

  it('dots a ready update and actionable failures only', () => {
    expect(updateAttention('ready', undefined, null)).toBe('ready')
    expect(updateAttention('failed', 'swap-denied', null)).toBe('action')
    expect(updateAttention('failed', 'rolled-back', null)).toBe('action')
    expect(updateAttention('building', undefined, behind)).toBeNull()
    expect(updateAttention('idle', undefined, behind)).toBeNull()
  })

  it('dots a missing clone only once an update exists, and never a pause the user caused', () => {
    expect(updateAttention('blocked', 'no-clone', behind)).toBe('action')
    expect(updateAttention('blocked', 'no-clone', { status: 'current' })).toBeNull()
    expect(updateAttention('blocked', 'dirty', behind)).toBeNull()
    expect(updateAttention('blocked', 'off-main', behind)).toBeNull()
    expect(updateAttention('blocked', 'clone-unavailable', behind)).toBeNull()
  })
})

describe('checksOnOpen', () => {
  it('checks an idle or ready run when no check is running, and nothing else', () => {
    expect(checksOnOpen('idle', false)).toBe(true)
    expect(checksOnOpen('ready', false)).toBe(true)
    expect(checksOnOpen('ready', true)).toBe(false)
    expect(checksOnOpen('idle', true)).toBe(false)
    expect(checksOnOpen('building', false)).toBe(false)
    expect(checksOnOpen('failed', false)).toBe(false)
    expect(checksOnOpen('blocked', false)).toBe(false)
  })
})

describe('shouldAutoBuild', () => {
  const base = { check: { status: 'behind' as const, sha: 'dddd' }, building: false, readySha: null, lastFailedSha: null, rejectedSha: null }

  it('builds a new remote tip', () => {
    expect(shouldAutoBuild(base)).toBe(true)
  })

  it('skips while building, without a sha, and when not behind', () => {
    expect(shouldAutoBuild({ ...base, building: true })).toBe(false)
    expect(shouldAutoBuild({ ...base, check: { status: 'behind' } })).toBe(false)
    expect(shouldAutoBuild({ ...base, check: { status: 'current' } })).toBe(false)
  })

  it('skips the staged, failed and rejected commits only', () => {
    expect(shouldAutoBuild({ ...base, readySha: 'dddd' })).toBe(false)
    expect(shouldAutoBuild({ ...base, readySha: 'cccc' })).toBe(true)
    expect(shouldAutoBuild({ ...base, lastFailedSha: 'dddd' })).toBe(false)
    expect(shouldAutoBuild({ ...base, lastFailedSha: 'cccc' })).toBe(true)
    expect(shouldAutoBuild({ ...base, rejectedSha: 'dddd' })).toBe(false)
  })
})

describe('parseFakeRun', () => {
  it('parses the forms the Updates control can show', () => {
    expect(parseFakeRun('building')).toEqual({ phase: 'building', log: '' })
    expect(parseFakeRun('ready')).toEqual({ phase: 'ready', log: '', readySha: '0000000' })
    expect(parseFakeRun('ready:relaunching')).toEqual({ phase: 'ready', log: '', readySha: '0000000', relaunchQueued: true })
    expect(parseFakeRun('failed')).toMatchObject({ phase: 'failed', reason: 'build' })
    expect(parseFakeRun('failed:swap-denied')).toMatchObject({ phase: 'failed', reason: 'swap-denied' })
    expect(parseFakeRun('blocked:dirty')).toEqual({ phase: 'blocked', reason: 'dirty', log: '' })
  })

  it('returns null for junk', () => {
    expect(parseFakeRun(undefined)).toBeNull()
    expect(parseFakeRun('blocked')).toBeNull()
    expect(parseFakeRun('failed:nope')).toBeNull()
    expect(parseFakeRun('ready:x')).toBeNull()
    expect(parseFakeRun('sideways')).toBeNull()
  })
})

describe('backgroundBuildScript', () => {
  // A real git: what decides 22 versus 23 is how the shell reads git's failure, which no fake can show.
  let root: string
  let clone: string
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  const git = (cwd: string, ...args: string[]): void => {
    const r = spawnSync('git', ['-c', 'user.name=Example', '-c', 'user.email=example@example.com', ...args], { cwd, env })
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
  }
  // Through the same wrapper production uses. The stand-in login shell takes `-lc <command>`, reads no
  // profile (so the test's PATH reaches git unchanged), and like fish refuses POSIX-only syntax, so a
  // script handed to the login shell itself fails here as it would there.
  const run = (path = env.PATH, stage = false, extra: NodeJS.ProcessEnv = {}): { status: number | null; out: string } => {
    const shell = join(root, 'login-shell')
    writeFileSync(
      shell,
      '#!/bin/sh\n[ "$1" = -lc ] || exit 99\ncase "$2" in *esac*) echo "unsupported syntax" >&2; exit 127;; esac\nexec /bin/sh -c "$2"\n'
    )
    chmodSync(shell, 0o755)
    const script = backgroundBuildScript({ remote: join(root, 'upstream'), branch: 'main', stage })
    const [cmd, ...args] = viaLoginShell(shell, script).args
    const r = spawnSync(cmd, args, {
      cwd: clone,
      env: { ...env, ...viaLoginShell(shell, script).env, ...extra, PATH: path },
      encoding: 'utf8'
    })
    return { status: r.status, out: r.stdout + r.stderr }
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'build-script-'))
    const upstream = join(root, 'upstream')
    mkdirSync(upstream)
    git(upstream, 'init', '-q', '-b', 'main')
    // A setup step that records its arguments, in the checkout from the start as in a real clone, so a
    // failure path that ran it would show.
    mkdirSync(join(upstream, 'scripts'))
    writeFileSync(
      join(upstream, 'scripts', 'setup.mjs'),
      "import { writeFileSync } from 'node:fs'\nwriteFileSync('setup-args.json', JSON.stringify(process.argv.slice(2)))\n"
    )
    git(upstream, 'add', '.')
    git(upstream, 'commit', '-q', '-m', 'one')
    git(root, 'clone', '-q', upstream, 'clone')
    clone = join(root, 'clone')
    // The next commit adds the file a test leaves untracked.
    writeFileSync(join(upstream, 'notes.txt'), 'upstream\n')
    git(upstream, 'add', '.')
    git(upstream, 'commit', '-q', '-m', 'two')
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const setupArgs = (): unknown => JSON.parse(readFileSync(join(clone, 'setup-args.json'), 'utf8'))
  const setupRan = (): boolean => existsSync(join(clone, 'setup-args.json'))

  // HEAD is the commit the build records, so moving the files alone is not enough.
  const head = (cwd: string): string => spawnSync('git', ['rev-parse', 'HEAD'], { cwd, env, encoding: 'utf8' }).stdout.trim()

  it('fast-forwards, then runs setup to stage the build', () => {
    expect(run(env.PATH, true).status).toBe(0)
    expect(head(clone)).toBe(head(join(root, 'upstream')))
    expect(readFileSync(join(clone, 'notes.txt'), 'utf8')).toBe('upstream\n')
    expect(setupArgs()).toEqual(['--stage'])
  })

  it('runs setup to install directly when not staging', () => {
    expect(run().status).toBe(0)
    expect(setupArgs()).toEqual([])
  })

  // A stand-in for the node that built the app, in a folder whose name has a space. It records the PATH
  // it was started with, then runs setup with the real node. It isn't named `node`, so running it
  // can't be mistaken for running whatever `node` PATH finds once its folder leads PATH.
  const recordedNode = (): string => {
    const bin = join(root, 'Node Home', 'bin')
    mkdirSync(bin, { recursive: true })
    const node = join(bin, 'recorded-node')
    writeFileSync(node, `#!/bin/sh\nprintf '%s' "$PATH" > recorded-node-path.txt\nexec "${process.execPath}" "$@"\n`)
    chmodSync(node, 0o755)
    return node
  }
  const recordedNodePath = (): string | null => {
    const file = join(clone, 'recorded-node-path.txt')
    return existsSync(file) ? readFileSync(file, 'utf8') : null
  }

  it('runs setup with the recorded node, whose folder leads PATH', () => {
    const node = recordedNode()
    expect(run(env.PATH, true, { SWITCHBOARD_NODE: node }).status).toBe(0)
    // Setup builds the fetched commit, so it runs only after the fast-forward.
    expect(head(clone)).toBe(head(join(root, 'upstream')))
    expect(setupArgs()).toEqual(['--stage'])
    expect(recordedNodePath()?.split(':')[0]).toBe(dirname(node))
  })

  it('runs setup with the login shell\'s node when no node is recorded', () => {
    recordedNode()
    expect(run(env.PATH, false, { SWITCHBOARD_NODE: undefined }).status).toBe(0)
    expect(setupArgs()).toEqual([])
    expect(recordedNodePath()).toBeNull()
  })

  it("runs setup with the login shell's node when the recorded node was uninstalled", () => {
    const node = recordedNode()
    rmSync(node)
    expect(run(env.PATH, true, { SWITCHBOARD_NODE: node }).status).toBe(0)
    expect(setupArgs()).toEqual(['--stage'])
  })

  it('exits 20 without running setup when the fetch fails', () => {
    renameSync(join(root, 'upstream'), join(root, 'gone'))
    expect(run().status).toBe(20)
    expect(setupRan()).toBe(false)
  })

  it('exits 21 without running setup when local main has a commit upstream lacks', () => {
    git(clone, 'pull', '-q', '--ff-only')
    writeFileSync(join(clone, 'local.txt'), 'local\n')
    git(clone, 'add', '.')
    git(clone, 'commit', '-q', '-m', 'local')
    expect(run().status).toBe(21)
    expect(setupRan()).toBe(false)
  })

  it('exits 22 when another git command holds the index lock', () => {
    writeFileSync(join(clone, '.git', 'index.lock'), '')
    expect(run().status).toBe(22)
    expect(setupRan()).toBe(false)
  })

  it('exits 22 when the lock that blocked the merge is already gone', () => {
    // Another command's lock usually outlives the failed merge by only milliseconds.
    const realGit = spawnSync('/bin/sh', ['-c', 'command -v git'], { env, encoding: 'utf8' }).stdout.trim()
    const bin = join(root, 'bin')
    mkdirSync(bin)
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\nif [ "$1" = merge ]; then echo "fatal: Unable to create '$PWD/.git/index.lock': File exists." >&2; exit 128; fi\nexec "${realGit}" "$@"\n`
    )
    chmodSync(join(bin, 'git'), 0o755)
    expect(run(`${bin}:${env.PATH}`).status).toBe(22)
    expect(setupRan()).toBe(false)
  })

  it('exits 23 rather than overwrite an ignored file that upstream now tracks', () => {
    writeFileSync(join(clone, '.git', 'info', 'exclude'), 'notes.txt\n')
    writeFileSync(join(clone, 'notes.txt'), 'private\n')
    expect(run().status).toBe(23)
    expect(readFileSync(join(clone, 'notes.txt'), 'utf8')).toBe('private\n')
    expect(setupRan()).toBe(false)
  })

  it('exits 23 when an untracked file is in the way, and keeps git\'s message for the log', () => {
    writeFileSync(join(clone, 'notes.txt'), 'local\n')
    const r = run()
    expect(r.status).toBe(23)
    expect(r.out).toContain('notes.txt')
    expect(setupRan()).toBe(false)
  })
})
