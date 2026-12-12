import { describe, expect, it } from 'vitest'
import { DEFAULT_CHAT_ENABLED, parseChatEnabled } from '../src/renderer/lib/chatPreference'

describe('parseChatEnabled', () => {
  it('follows the default when nothing has been stored', () => {
    expect(parseChatEnabled(null)).toBe(DEFAULT_CHAT_ENABLED)
    expect(parseChatEnabled('')).toBe(DEFAULT_CHAT_ENABLED)
  })

  // At one fallback, "absence follows the fallback" and "always returns that value" agree on every
  // input, so the rule is pinned at both.
  it('follows the fallback for absent or unreadable records, whichever fallback it is', () => {
    for (const fallback of [true, false]) {
      expect(parseChatEnabled(null, fallback)).toBe(fallback)
      expect(parseChatEnabled('', fallback)).toBe(fallback)
      expect(parseChatEnabled('not json', fallback)).toBe(fallback)
      expect(parseChatEnabled('null', fallback)).toBe(fallback)
      expect(parseChatEnabled('{}', fallback)).toBe(fallback)
    }
  })

  it('honors an explicit choice at either fallback', () => {
    for (const fallback of [true, false]) {
      expect(parseChatEnabled('{"enabled":true}', fallback)).toBe(true)
      expect(parseChatEnabled('{"enabled":false}', fallback)).toBe(false)
    }
  })

  // Only a boolean is a choice; a truthy or falsy stand-in follows the fallback in both directions.
  it('treats a non-boolean `enabled` as no choice', () => {
    for (const fallback of [true, false]) {
      expect(parseChatEnabled('{"enabled":"true"}', fallback)).toBe(fallback)
      expect(parseChatEnabled('{"enabled":"false"}', fallback)).toBe(fallback)
      expect(parseChatEnabled('{"enabled":1}', fallback)).toBe(fallback)
      expect(parseChatEnabled('{"enabled":0}', fallback)).toBe(fallback)
    }
  })
})
