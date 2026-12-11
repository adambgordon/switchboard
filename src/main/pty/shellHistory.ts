import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

/**
 * The `.zshenv` of the `ZDOTDIR` a zsh terminal starts with. zsh reads `$ZDOTDIR` afresh for each
 * startup file, so restoring the user's value as the first act makes their own `.zprofile`, `.zshrc`
 * and `.zlogin` load from their usual place, and the system `zshrc` points `HISTFILE` at their usual
 * file. The only lasting effect is a one-shot `zshaddhistory` hook that refuses the first history line
 * equal to the boot line, so the user's later commands are still recorded, including a retyped copy of
 * that same command. The hook also accepts the line with each `>` written `>|`, the form zsh records
 * under `HIST_ALLOW_CLOBBER`; the boot lines hold only plain `>` redirections.
 */
export const ZSH_SHIM_ZSHENV = [
  '# Written by Switchboard. Restores ZDOTDIR, keeps the one launch line Switchboard types out of',
  '# history, then reads your own .zshenv.',
  'if (( ${+SWITCHBOARD_ORIG_ZDOTDIR} )); then',
  '  export ZDOTDIR=$SWITCHBOARD_ORIG_ZDOTDIR',
  '  unset SWITCHBOARD_ORIG_ZDOTDIR',
  'else',
  '  unset ZDOTDIR',
  'fi',
  'typeset -g _switchboard_boot_line=${SWITCHBOARD_BOOT_LINE-}',
  'unset SWITCHBOARD_BOOT_LINE',
  'if [[ -n $_switchboard_boot_line ]]; then',
  '  _switchboard_skip_boot_line() {',
  '    emulate -L zsh',
  '    trap - ZERR',
  "    local line=${1%$'\\n'}",
  '    [[ $line == "$_switchboard_boot_line" || $line == "${_switchboard_boot_line//>/>|}" ]] || return 0',
  '    zshaddhistory_functions=(${zshaddhistory_functions:#_switchboard_skip_boot_line})',
  '    unset _switchboard_boot_line',
  '    return 1',
  '  }',
  '  zshaddhistory_functions+=(_switchboard_skip_boot_line)',
  'fi',
  'if [[ -r ${ZDOTDIR-$HOME}/.zshenv ]]; then',
  '  builtin source ${ZDOTDIR-$HOME}/.zshenv',
  'fi',
  ''
].join('\n')

/**
 * The env additions that start a zsh terminal through the shim in `shimDir`. Empty for any other
 * shell, and when there is no shim to point at: a `ZDOTDIR` with no `.zshenv` would make zsh skip
 * every user startup file, and with them the PATH that finds the agent. The user's own `ZDOTDIR`, if
 * set at all (an empty value included), travels alongside so the shim can put it back.
 */
export function historyShimEnv(
  shell: string,
  baseEnv: NodeJS.ProcessEnv,
  bootLine: string,
  shimDir: string | null
): Record<string, string> {
  if (shimDir === null || basename(shell) !== 'zsh') return {}
  const env: Record<string, string> = { ZDOTDIR: shimDir, SWITCHBOARD_BOOT_LINE: bootLine }
  if (baseEnv.ZDOTDIR !== undefined) env.SWITCHBOARD_ORIG_ZDOTDIR = baseEnv.ZDOTDIR
  return env
}

/**
 * Makes sure `dir/.zshenv` holds exactly `ZSH_SHIM_ZSHENV`, and reports whether it does. A rewrite
 * goes through a temporary file renamed into place, so a shell starting at the same moment never reads
 * half a file. Any failure returns false, and the caller then starts zsh without the shim.
 */
export function ensureZshShim(dir: string): boolean {
  const target = join(dir, '.zshenv')
  try {
    mkdirSync(dir, { recursive: true })
    try {
      if (readFileSync(target, 'utf8') === ZSH_SHIM_ZSHENV) return true
    } catch {
      // Missing or unreadable: write it below.
    }
    const temp = join(dir, `.zshenv.${randomUUID()}.tmp`)
    try {
      writeFileSync(temp, ZSH_SHIM_ZSHENV)
      renameSync(temp, target)
    } catch (err) {
      rmSync(temp, { force: true })
      throw err
    }
    return true
  } catch {
    return false
  }
}
