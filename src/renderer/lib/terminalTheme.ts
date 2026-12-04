import type { AgentKind } from '@shared/types'
import type { ResolvedTheme } from './theme'

// xterm color palettes, one per app theme. Each agent draws its own ANSI-colored TUI, so a palette
// sets the terminal's DEFAULT bg/fg, the 16-color ANSI palette the output maps onto (tuned warm to
// match the paper/graphite identity — muted on light, brightened for legibility on dark) and the
// cobalt selection. The cursor colors depend on the agent too, so terminalTheme adds them below.
// The active theme is swapped live via `term.options.theme` when the app theme flips (see the theme
// effect in TerminalView), so a running session recolors in place.
const LIGHT_PALETTE = {
  background: '#ffffff',
  foreground: '#1a1a1a',
  selectionBackground: 'rgba(31, 90, 230, 0.18)',
  black: '#262626',
  red: '#c8341a',
  green: '#3a7d44',
  yellow: '#9a6b00',
  blue: '#2f5fa8',
  magenta: '#8a3fa0',
  cyan: '#1f7a8c',
  white: '#6b6b6b',
  brightBlack: '#9a9a9a',
  brightRed: '#e2431d',
  brightGreen: '#4a9d57',
  brightYellow: '#b8860b',
  brightBlue: '#3f73c4',
  brightMagenta: '#a85bbf',
  brightCyan: '#2a96aa',
  brightWhite: '#1a1a1a'
}

// Neutral dark theme: bg matches the dark --paper-pane (#212121, the main content surface the terminal
// fills — kept in lockstep with tokens.css so the canvas and its surrounding pane read as one), fg is
// the dark --ink, and the ANSI palette is lifted to read on the dark surface. Neutral grays (no warm
// cast); chromatic slots stay vivid. Cobalt selection at a higher alpha for contrast.
// xterm's theme takes literal colors — it cannot read a CSS variable — so these two MUST be updated
// by hand whenever --paper-pane moves, or the terminal seams against the pane it sits in.
const DARK_PALETTE = {
  background: '#212121',
  foreground: '#f2f2f2',
  selectionBackground: 'rgba(59, 108, 240, 0.3)',
  black: '#3a3a3a',
  red: '#f0786a',
  green: '#7fb685',
  yellow: '#d3a04a',
  blue: '#6f9bff',
  magenta: '#c98bd6',
  cyan: '#5fb5c4',
  white: '#c0c0c0',
  brightBlack: '#626262',
  brightRed: '#ff8a7e',
  brightGreen: '#93c999',
  brightYellow: '#e6b860',
  brightBlue: '#84a7ff',
  brightMagenta: '#dba0e6',
  brightCyan: '#74c6d4',
  brightWhite: '#f2f2f2'
}

const PALETTES = { light: LIGHT_PALETTE, dark: DARK_PALETTE }

type TerminalTheme = typeof LIGHT_PALETTE & { cursor: string; cursorAccent: string }

// Claude Code hides the terminal's cursor and draws its own reverse-video block, so a visible
// terminal cursor would paint a second caret beside it, and Claude terminals keep it transparent.
// Codex draws no caret of its own and relies on the terminal's cursor, so Codex terminals show it
// in the theme's ink, with the background as the accent so a block style reads as reverse video.
// Transparency does not hide a block cursor. The WebGL renderer drops the alpha channel when it
// colors a block cursor's cell, so a transparent cursor in block style paints an opaque black block.
export function terminalTheme(agent: AgentKind, theme: ResolvedTheme): TerminalTheme {
  const palette = PALETTES[theme]
  return {
    ...palette,
    cursor: agent === 'codex' ? palette.foreground : 'rgba(0,0,0,0)',
    cursorAccent: palette.background
  }
}
