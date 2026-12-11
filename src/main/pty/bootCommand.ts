import { type AgentKind } from '../../shared/types'
import { CODEX_REPLAY_ROWS } from '../../shared/terminalHistory'

const CODEX_OVERRIDES = [
  `tui.terminal_resize_reflow_max_rows=${CODEX_REPLAY_ROWS}`,
  // OSC 9 carries only display text, so exclude turn-complete previews before the prefix-only
  // input scanner sees them.
  'tui.notifications=["approval-requested","plan-mode-prompt"]',
  'tui.notification_method="osc9"',
  'tui.notification_condition="always"'
]

/**
 * Command-line overrides already force Codex off its shared background server; `--no-daemon` says
 * so explicitly, which keeps Codex from reporting it as a startup warning. Releases that predate the
 * flag reject it outright, and which release runs can depend on the terminal's directory, so the
 * terminal's own shell asks that Codex at launch and adds the flag only if its help lists it.
 */
const CODEX_NO_DAEMON_IF_SUPPORTED =
  '$(codex --help 2>/dev/null | grep -q -e --no-daemon && echo --no-daemon)'

/**
 * The modes a Claude `--resume` alone replaces with the settings' `defaultMode`, which can be wider,
 * so they are passed back explicitly. Claude restores every other mode itself, or deliberately
 * doesn't, so they get no flag. Only these literals are ever typed, so the recorded value never
 * reaches the shell.
 */
const RESUME_MODE_FLAGS: Readonly<Record<string, string>> = {
  default: '--permission-mode default',
  manual: '--permission-mode manual'
}

/**
 * The shell command to type to boot an agent. Claude resumes by id (`--resume`) or starts a fresh
 * session with a PRE-ASSIGNED id (`--session-id`). A Claude resume also carries the session's latest
 * recorded `permissionMode` when it is one of `RESUME_MODE_FLAGS`. Codex resumes by id
 * (`codex resume <id>`) but mints its OWN id for a new session. Codex rebuilds terminal scrollback
 * from its source-backed transcript after a resize; cap that replay explicitly rather than
 * inheriting whatever its terminal detection resolves to for a host it does not recognize — see
 * `shared/terminalHistory`.
 */
export function bootCommandFor(
  agent: AgentKind,
  origin: 'resume' | 'new',
  sessionId: string,
  permissionMode?: string | null
): string {
  if (agent === 'codex') {
    const overrides = CODEX_OVERRIDES.map((value) => `-c '${value}'`).join(' ')
    const command = `codex ${CODEX_NO_DAEMON_IF_SUPPORTED} ${overrides}`
    return origin === 'resume' ? `${command} resume ${sessionId}` : command
  }
  if (origin === 'new') return `claude --session-id ${sessionId}`
  const flag = permissionMode != null && Object.hasOwn(RESUME_MODE_FLAGS, permissionMode)
    ? RESUME_MODE_FLAGS[permissionMode]
    : null
  return flag ? `claude --resume ${sessionId} ${flag}` : `claude --resume ${sessionId}`
}

/**
 * Control bytes that clear the shell's input line before we type the boot command: Ctrl-E
 * (end-of-line) then Ctrl-U (kill-line). Together they wipe any pre-existing content on the line —
 * regardless of cursor position — under the standard zsh/bash emacs keymaps, and are no-ops on an
 * empty prompt. Without this, stray content already on the prompt fuses onto our command: e.g. a
 * recalled-history `claude --session-id <id>` (from an up-arrow, or a keystroke typed in the brief
 * window before boot) with `claude --resume <id>` typed onto it, which claude rejects with
 * "--session-id can only be used with --continue or --resume if --fork-session is also specified."
 * Clearing first makes the boot command immune to whatever is on the line, whatever put it there.
 */
const CLEAR_LINE = '\x05\x15'

/**
 * The exact bytes written to the PTY to boot an agent: clear the line, type the command, submit with
 * `\r`. Kept here — separate from the node-pty-bound PtyManager — so it stays a pure function and is
 * unit-testable without spawning a real PTY.
 */
export function bootPayloadFor(
  agent: AgentKind,
  origin: 'resume' | 'new',
  sessionId: string,
  permissionMode?: string | null
): string {
  return bootPayloadForCommand(bootCommandFor(agent, origin, sessionId, permissionMode))
}

/** The boot bytes for a command already built by `bootCommandFor`. */
export function bootPayloadForCommand(command: string): string {
  return `${CLEAR_LINE}${command}\r`
}
