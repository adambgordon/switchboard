import type { ResolvedTheme } from './theme'

// xterm color themes, one per app theme. claude draws its own ANSI-colored TUI, so a theme sets
// the terminal's DEFAULT bg/fg, the 16-color ANSI palette claude's output maps onto (tuned warm to
// match the paper/graphite identity — muted on light, brightened for legibility on dark), the
// cobalt selection, and a transparent cursor. The cursor is transparent in BOTH themes: Switchboard
// hides its own caret and defers to Claude's reverse-video block, so xterm's hardware cursor would
// otherwise paint a redundant second caret on the same cell. The active theme is swapped live via
// `term.options.theme` when the app theme flips (see the theme effect in TerminalView), so a running claude
// session recolors in place.
const LIGHT_THEME = {
  background: '#ffffff',
  foreground: '#1a1a1a',
  cursor: 'rgba(0,0,0,0)',
  cursorAccent: '#ffffff',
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
const DARK_THEME = {
  background: '#212121',
  foreground: '#f2f2f2',
  cursor: 'rgba(0,0,0,0)',
  cursorAccent: '#212121',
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

const THEMES = { light: LIGHT_THEME, dark: DARK_THEME }

export function terminalTheme(theme: ResolvedTheme): typeof LIGHT_THEME {
  return THEMES[theme]
}
