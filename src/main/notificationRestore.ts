/** A click can arrive before a window first shows or its restored tabs have reported their owner. */
export class NotificationRestore {
  waitingForLayouts = false
  private unshown = new Set<number>()
  private unreported = new Map<number, ReadonlySet<string>>()

  register(id: number, restoredTabs?: readonly string[]): void {
    this.unshown.add(id)
    if (restoredTabs) this.unreported.set(id, new Set(restoredTabs))
  }

  reported(id: number): boolean {
    return this.unreported.delete(id)
  }

  present(id: number, win: { show(): void; showInactive(): void }, clickPending: boolean): void {
    if (this.unshown.has(id) && clickPending) win.showInactive()
    else win.show()
    this.unshown.delete(id)
  }

  closed(id: number): void {
    this.unreported.delete(id)
    this.unshown.delete(id)
  }

  blocks(sessionId: string | null): boolean {
    if (this.waitingForLayouts || this.unshown.size > 0) return true
    return sessionId !== null && [...this.unreported.values()].some(ids => ids.has(sessionId))
  }

  windowForReveal<T>(sessionId: string | null, existing: T | undefined, open: () => void): T | undefined {
    if (this.blocks(sessionId)) return
    // Opening registers the new window. Its first presentation resumes the pending click.
    if (existing === undefined) open()
    return existing
  }
}
