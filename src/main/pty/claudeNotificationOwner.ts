import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const inspect = async (pid: number, fields: string): Promise<string> => {
  const { stdout } = await exec('/bin/ps', ['-ww', '-p', String(pid), '-o', fields], {
    timeout: 1500, maxBuffer: 64 * 1024
  })
  return stdout.trim()
}

/** Older clients can lack the interactive registry. Recognize Switchboard's exact launch arguments. */
function launchedWithId(command: string, sessionId: string): boolean {
  const args = command.split(/\s+/)
  const program = basename(args.shift() ?? '')
  if (program === 'node' || program === 'bun') {
    const script = args.shift() ?? ''
    if (basename(script) !== 'claude' && !script.endsWith('/@anthropic-ai/claude-code/cli.js')) return false
  } else if (program !== 'claude') return false
  return args.length === 2 && (args[0] === '--session-id' || args[0] === '--resume') && args[1] === sessionId
}

/** The shell outlives its agent. Check its foreground job at the moment a turn would notify. */
export async function ownsClaudeNotification(
  shellPid: number,
  sessionId: string,
  root = join(homedir(), '.claude', 'sessions'),
  processFields = inspect
): Promise<boolean> {
  try {
    const groups = /^(\d+)\s+(\d+)$/.exec(await processFields(shellPid, 'pgid=,tpgid='))
    if (!groups || groups[1] === groups[2]) return false
    const job = Number(groups[2])
    if (!Number.isSafeInteger(job) || job <= 0) return false
    let registry: boolean | undefined
    try {
      const row = JSON.parse(await readFile(join(root, job + '.json'), 'utf8'))
      registry = row?.kind === 'interactive' && row.pid === job && row.sessionId === sessionId
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false
    }
    const current = /^(\d+)\s+(\d+)\s+(\d+)\s+([^\r\n]+)$/.exec(await processFields(job, 'ppid=,pgid=,tpgid=,command='))
    if (!current || Number(current[1]) !== shellPid || Number(current[2]) !== job || Number(current[3]) !== job) return false
    return registry ?? launchedWithId(current[4], sessionId)
  } catch {
    // A stopped, unobservable or ambiguous job cannot attribute the session's event to this terminal.
    return false
  }
}
