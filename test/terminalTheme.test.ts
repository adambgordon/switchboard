import { describe, expect, it } from 'vitest'
import { terminalTheme } from '../src/renderer/lib/terminalTheme'

describe('terminalTheme', () => {
  it('shows the Codex cursor in the light theme ink, with the paper as its accent', () => {
    const theme = terminalTheme('codex', 'light')
    expect(theme.cursor).toBe('#1a1a1a')
    expect(theme.cursorAccent).toBe('#ffffff')
  })

  it('shows the Codex cursor in the dark theme ink, with the paper as its accent', () => {
    const theme = terminalTheme('codex', 'dark')
    expect(theme.cursor).toBe('#f2f2f2')
    expect(theme.cursorAccent).toBe('#212121')
  })

  it('keeps the Claude cursor transparent in both themes', () => {
    expect(terminalTheme('claude', 'light').cursor).toBe('rgba(0,0,0,0)')
    expect(terminalTheme('claude', 'dark').cursor).toBe('rgba(0,0,0,0)')
  })

  it('gives both agents the same palette for each theme', () => {
    expect(terminalTheme('claude', 'light').background).toBe('#ffffff')
    expect(terminalTheme('codex', 'light').background).toBe('#ffffff')
    expect(terminalTheme('claude', 'dark').background).toBe('#212121')
    expect(terminalTheme('codex', 'dark').background).toBe('#212121')
    expect(terminalTheme('codex', 'dark').brightYellow).toBe('#e6b860')
    expect(terminalTheme('claude', 'dark').brightYellow).toBe('#e6b860')
  })
})
