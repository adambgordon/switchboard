/** A held before-quit leaves renderer IPC live. Tear down on the quit that closes the windows. */
export function beforeQuit(withdraw: () => Promise<void> | undefined, teardown: () => void, quit: () => void) {
  let phase: 'active' | 'waiting' | 'ready' | 'finished' = 'active'
  const resume = (): void => {
    phase = 'ready'
    quit()
  }
  return (event: { preventDefault(): void }): void => {
    if (phase === 'active') {
      phase = 'waiting'
      try {
        const pending = withdraw()
        if (pending) void pending.then(resume, resume)
        else phase = 'ready'
      } catch {
        // Outstanding withdrawals are persisted for the next launch.
        phase = 'ready'
      }
    }
    if (phase === 'waiting') event.preventDefault()
    else if (phase === 'ready') {
      phase = 'finished'
      teardown()
    }
  }
}
