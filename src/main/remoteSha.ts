/**
 * The update check's lookup: `git ls-remote <url> <branch>` in a login shell, settled with the tip
 * commit. It imports no `electron`, so test/remoteSha.test.ts runs it against stub shells.
 */
import { spawn } from 'node:child_process'

export function remoteSha(shell: string, url: string, branch: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    // Its own process group, so the deadline stops the git the shell starts, not only the shell.
    const child = spawn(shell, ['-lc', `git ls-remote ${url} ${branch}`], { detached: true })
    let out = ''
    let err = ''
    let timedOut = false
    // Rejects at the deadline rather than at `close`, because a process that ignores the signal would
    // hold the pipes open and leave the check pending.
    const timer = setTimeout(() => {
      timedOut = true
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGTERM')
      } catch {
        /* already exited */
      }
      reject(new Error('timeout'))
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d: string) => (out += d))
    child.stderr.on('data', (d: string) => (err += d))
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (timedOut) return
      if (code !== 0) {
        reject(new Error(err.trim() || `git ls-remote exited ${code ?? '?'}`))
        return
      }
      const sha = out.split(/\s/)[0] // "<sha>\trefs/heads/main"
      if (/^[0-9a-f]{7,40}$/i.test(sha)) resolve(sha)
      else reject(new Error('no ref'))
    })
  })
}
