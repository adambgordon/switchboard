import { describe, expect, it } from 'vitest'
import { landingView } from '../src/renderer/lib/conversationView'

// One rule for every way a conversation lands in a pane: a row click, keyboard switching, and a
// Back/Forward step.
describe('landingView', () => {
  it('shows a remembered Terminal where this pane owns the live terminal', () => {
    expect(landingView('terminal', true, true)).toBe('terminal')
  })

  it('falls back to Formatted for a remembered Terminal with no live terminal', () => {
    expect(landingView('terminal', false, false)).toBe('transcript')
  })

  it('falls back to Formatted for a remembered Terminal owned elsewhere', () => {
    expect(landingView('terminal', true, false)).toBe('transcript')
  })

  it('defaults a never-opened live conversation to Terminal when this pane owns it', () => {
    expect(landingView(undefined, true, true)).toBe('terminal')
  })

  it('defaults a never-opened live conversation to Formatted when its terminal is elsewhere', () => {
    expect(landingView(undefined, true, false)).toBe('transcript')
  })

  it('defaults a never-opened conversation with no live terminal to Formatted', () => {
    expect(landingView(undefined, false, false)).toBe('transcript')
  })

  it('keeps a remembered Formatted even where the live default would be Terminal', () => {
    // Live and owned, so the remembered value and the default disagree.
    expect(landingView('transcript', true, true)).toBe('transcript')
  })
})
