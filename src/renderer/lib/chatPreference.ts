/**
 * Default for the Chat mode preference when the user has never expressed one.
 *
 * An ABSENT stored value means "never chosen" and follows this constant, so flipping it later
 * reaches everyone who has not chosen. That only holds because the preference is written when the
 * user changes it and never merely because a window mounted — see `useChatEnabled`.
 */
export const DEFAULT_CHAT_ENABLED = false

/**
 * Read the stored preference, falling back for anything that is not an explicit boolean choice:
 * absent (never chosen), unparseable, or without a boolean `enabled` field.
 *
 * Pure and React-free so the rule is reachable by a test, as `parseTabsEnabled` is. `fallback` is a
 * parameter so a test can pin "absence follows the default" at BOTH values: at any one default,
 * that rule and a function returning a constant agree on every input.
 */
export function parseChatEnabled(
  raw: string | null,
  fallback: boolean = DEFAULT_CHAT_ENABLED
): boolean {
  if (!raw) return fallback
  try {
    const stored = JSON.parse(raw) as { enabled?: unknown } | null
    return typeof stored?.enabled === 'boolean' ? stored.enabled : fallback
  } catch {
    return fallback
  }
}
