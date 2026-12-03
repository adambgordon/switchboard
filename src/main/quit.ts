/** Electron's before-quit is synchronous. Keep the first quit pending until cleanup settles,
 * then re-enter the normal quit sequence so will-quit can apply a staged update. */
export function beforeQuit(prepare: () => Promise<void> | undefined, quit: () => void) {
  let phase: 'active' | 'waiting' | 'ready' = 'active'
  return (event: { preventDefault(): void }): void => {
    if (phase === 'waiting') {
      event.preventDefault()
      return
    }
    if (phase === 'ready') return
    phase = 'ready'
    const pending = prepare()
    if (!pending) return
    event.preventDefault()
    phase = 'waiting'
    const resume = (): void => {
      phase = 'ready'
      quit()
    }
    void pending.then(resume, resume)
  }
}
