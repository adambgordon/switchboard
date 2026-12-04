import { describe, expect, it } from 'vitest'
import { NavigationCoordinator, type NavigationHost } from '../src/main/navigation'
import { NotificationRestore } from '../src/main/notificationRestore'
import { activateNavigation, applyNotificationLanding, finishNavigation, WindowVisits } from '../src/renderer/lib/navigationActivation'
import { NO_PICKS, togglePick } from '../src/renderer/lib/railSelection'
import { NO_SELECTION, toggleSelected } from '../src/renderer/lib/tabSelection'
import type { NavigationAvailability, NavigationCommand, NavigationVisit } from '../src/shared/navigation'

const v = (sessionId: string, view: NavigationVisit['view'] = 'transcript'): NavigationVisit => ({ sessionId, view })
const flush = async () => { await Promise.resolve(); await Promise.resolve() }

function harness(restore?: NavigationHost['restoreTerminal'], immediateFocus = true) {
  const owners = new Map([['A', 1], ['B', 2], ['C', 3]])
  const live = new Set([1, 2, 3])
  const commands: Array<{ windowId: number; command: NavigationCommand }> = []
  const cancels: Array<[number, number]> = []
  const focuses: number[] = []
  const restores: string[] = []
  const changes: NavigationAvailability[] = []
  const nav = new NavigationCoordinator({
    ownerOf: (id) => owners.get(id),
    exists: (id) => live.has(id),
    activate: (windowId, command) => commands.push({ windowId, command: { ...command } }),
    cancel: (id, token) => { cancels.push([id, token]) },
    focus: (id) => { focuses.push(id); if (immediateFocus) nav.focused(id) },
    restoreTerminal: restore ?? (async (_id, sessionId) => { restores.push(sessionId); return true }),
    changed: (availability) => { changes.push({ ...availability }) }
  })
  const ack = (sent = commands.at(-1)!) => {
    nav.complete(sent.windowId, sent.command.requestId, v(sent.command.sessionId, sent.command.view ?? 'transcript'))
  }
  const seed = () => {
    nav.report(1, v('A'), true); nav.report(2, v('B', 'terminal'), true); nav.report(3, v('C'), true)
  }
  return { nav, owners, live, commands, cancels, focuses, restores, changes, ack, seed }
}

describe('NavigationCoordinator', () => {
  it('lands a cold notification after all restored windows have shown, including a later unrelated window', () => {
    const h = harness()
    const restore = new NotificationRestore()
    const shown: string[] = []
    const window = (id: number) => ({
      show: () => { shown.push('active ' + id); h.nav.focused(id) },
      showInactive: () => { shown.push('inactive ' + id) }
    })
    const revealWhenReady = () => {
      if (!restore.blocks('A')) h.nav.reveal(2, 'A', 'persistent', 'notification')
    }
    restore.waitingForLayouts = true
    restore.register(1, ['A'])
    restore.present(1, window(1), true)
    h.seed()
    restore.reported(1)
    revealWhenReady()
    expect(h.commands).toHaveLength(0)
    restore.register(2, ['B'])
    restore.waitingForLayouts = false
    revealWhenReady()
    expect(h.commands).toHaveLength(0)
    restore.present(2, window(2), true)
    revealWhenReady()
    expect(shown).toEqual(['inactive 1', 'inactive 2'])
    expect(h.commands).toHaveLength(1)
    expect(h.commands[0]).toMatchObject({ windowId: 1, command: { kind: 'notification', sessionId: 'A' } })
    h.ack()
    expect(h.focuses).toEqual([1])
    expect(h.nav.state.entries).toEqual([v('A')])
  })

  it('waits for the potential tab owner report and releases a closed restored window', () => {
    const restore = new NotificationRestore()
    const shown: string[] = []
    const win = { show: () => shown.push('active'), showInactive: () => shown.push('inactive') }
    restore.register(1, ['A'])
    restore.register(2, ['B'])
    restore.present(1, win, false)
    restore.closed(2)
    expect(restore.blocks('A')).toBe(true)
    expect(restore.blocks('B')).toBe(false)
    restore.reported(1)
    expect(restore.blocks('A')).toBe(false)
    restore.present(3, win, true)
    expect(shown).toEqual(['active', 'active'])
  })

  it('presents a newly opening chooser without taking focus from the clicked conversation', () => {
    const h = harness()
    const restore = new NotificationRestore()
    h.seed()
    h.nav.focused(1)
    restore.register(2)
    const unexpectedOpen = () => { throw new Error('No additional window is needed') }
    expect(restore.windowForReveal('A', 1, unexpectedOpen)).toBeUndefined()
    const shown: string[] = []
    restore.present(2, { show: () => { shown.push('active'); h.nav.focused(2) }, showInactive: () => shown.push('inactive') }, true)
    expect(shown).toEqual(['inactive'])
    expect(restore.windowForReveal('A', 1, unexpectedOpen)).toBe(1)
    h.nav.reveal(1, 'A', 'persistent', 'notification')
    h.ack()
    expect(h.cancels).toEqual([])
    expect(h.focuses).toEqual([1])
  })

  it('opens a separate chooser without turning a replay fallback into a visit or accepting an older activation', async () => {
    const h = harness(async () => false)
    const source = new WindowVisits()
    const hidden = new Set<string>()
    const report = (visit: NavigationVisit) => {
      const record = source.report(visit, hidden)
      if (record !== undefined) h.nav.report(1, visit, record, source.revision)
    }
    const acknowledge = (visit: NavigationVisit) => {
      source.acknowledge(visit)
      h.nav.complete(1, h.commands.at(-1)!.command.requestId, visit)
    }
    h.owners.set('B', 1)
    h.owners.set('C', 1)
    h.nav.focused(1)
    report(v('A')); report(v('B', 'terminal')); report(v('C'))
    h.nav.go(1, -1)
    await flush()
    expect(h.commands.at(-1)?.command).toMatchObject({ sessionId: 'B', view: 'transcript' })
    acknowledge(v('B'))

    h.nav.reveal(1, 'A', 'persistent', 'notification')
    const older = h.commands.at(-1)!.command
    source.begin('new-window')
    h.nav.intent(1, source.revision, true)
    report(v('B'))
    expect(source.revision).toBeGreaterThan(older.targetRevision)
    expect(h.cancels).toEqual([[1, older.requestId]])
    h.nav.complete(1, older.requestId, v('A'))
    expect(h.nav.state.entries).toEqual([v('A'), v('B', 'terminal'), v('C')])

    h.nav.report(2, null, false)
    h.nav.focused(2)
    h.nav.go(2, -1)
    await flush()
    expect(h.commands.at(-1)?.command).toMatchObject({ sessionId: 'B', view: 'transcript' })
    acknowledge(v('B'))
    h.nav.go(1, 1)
    expect(h.commands.at(-1)?.command).toMatchObject({ sessionId: 'C', kind: 'replay' })

    // An explicit visit in this window must still record the displayed fallback.
    source.begin(null)
    expect(source.report(v('B'), hidden)).toBe(true)
  })

  it.each(['handoff', 'retry'])('returns from a new chooser to the last committed stop while a %s is pending', async (phase) => {
    const transfers: Array<{ current: () => boolean; finish: () => void }> = []
    const h = harness((_id, _session, current) => new Promise(resolve => {
      transfers.push({ current, finish: () => resolve(true) })
    }))
    for (const id of ['A', 'B', 'C', 'D']) h.owners.set(id, 1)
    const source = new WindowVisits()
    const hidden = new Set<string>()
    const report = (visit: NavigationVisit) => {
      const record = source.report(visit, hidden)
      if (record !== undefined) h.nav.report(1, visit, record, source.revision)
    }
    h.nav.focused(1)
    report(v('A')); report(v('B', 'terminal')); report(v('C')); report(v('D'))
    h.nav.go(1, -1)
    expect(h.commands.at(-1)?.command.sessionId).toBe('C')
    source.acknowledge(v('C')); h.ack()
    h.nav.go(1, -1) // C is still displayed while B's terminal is transferring.

    if (phase === 'retry') {
      h.nav.go(1, -1) // A receives an activation, but has not committed.
      const stale = h.commands.at(-1)!
      expect(stale.command.sessionId).toBe('A')
      h.nav.go(1, 1) // Supersede it with another attempt to reach B.
      h.ack(stale)
      transfers.at(-1)!.finish()
      await flush()
      const sent = h.commands.at(-1)!
      expect(sent.command.sessionId).toBe('B')
      h.nav.complete(1, sent.command.requestId, null)
      expect(transfers).toHaveLength(3)
    }

    // The forward stop acquired its durable id during the handoff.
    h.nav.rekey('D', 'real-D')
    source.begin('new-window')
    h.nav.intent(1, source.revision, true)
    report(v('C'))
    for (const transfer of transfers) {
      expect(transfer.current()).toBe(false)
      transfer.finish()
    }
    await flush()
    expect(h.nav.state).toEqual({ entries: [v('A'), v('B', 'terminal'), v('C'), v('real-D')], cursor: 2, away: false })
    h.nav.report(2, null, false); h.nav.focused(2)
    h.nav.go(2, -1)
    expect(h.commands.at(-1)?.command.sessionId).toBe('C')
    h.ack()
    h.nav.go(1, 1)
    expect(h.commands.at(-1)?.command.sessionId).toBe('real-D')
  })

  it('keeps Welcome off the history stop when a new chooser interrupts its first Back', () => {
    const h = harness(() => new Promise(() => {}))
    h.nav.focused(1)
    h.nav.report(1, v('A', 'terminal'), true)
    h.nav.report(1, null, true)
    h.nav.go(1, -1)
    expect(h.nav.state.away).toBe(false)
    h.nav.intent(1, 1, true)
    expect(h.nav.state).toEqual({ entries: [v('A', 'terminal')], cursor: 0, away: true })
  })

  it('keeps a foreground identity correction when the pending Back target becomes hidden', () => {
    const h = harness(() => new Promise(() => {}))
    h.nav.focused(1)
    h.nav.report(1, v('B', 'terminal'), true)
    h.nav.report(1, v('C'), true)
    h.nav.go(1, -1)
    h.nav.retarget(1, 'C', 'linked-C')
    h.nav.setHiddenSessions(new Set(['B']))
    h.nav.intent(1, 1, true)
    expect(h.nav.state).toEqual({ entries: [v('B', 'terminal'), v('linked-C')], cursor: 1, away: false })
    expect(h.nav.availability.back).toBe(false)
  })

  it('keeps a zero-window click pending until its new destination has first painted', () => {
    const h = harness()
    const restore = new NotificationRestore()
    let existing: number | undefined
    let pending = true
    let opens = 0
    const resume = () => {
      const requester = restore.windowForReveal('new', existing, () => {
        opens++
        existing = 3
        restore.register(existing)
      })
      if (requester === undefined) return
      pending = false
      h.nav.reveal(requester, 'new', 'persistent', 'notification')
    }
    resume()
    expect(opens).toBe(1)
    expect(pending).toBe(true)
    h.nav.report(3, null, true)
    resume()
    expect(h.commands).toHaveLength(0)
    const shows: string[] = []
    restore.present(3, { show: () => { shows.push('active'); h.nav.focused(3) }, showInactive: () => shows.push('inactive') }, pending)
    resume()
    expect(shows).toEqual(['inactive'])
    expect(opens).toBe(1)
    expect(h.commands).toHaveLength(1)
    h.ack()
    expect(h.cancels).toEqual([])
    expect(h.focuses).toEqual([3])
    expect(h.nav.state.entries).toEqual([v('new')])
  })

  it.each(['sidebar', 'tabs'])('clears %s picks and the unread override only when a banner visit commits', (group) => {
    const h = harness()
    h.seed()
    h.nav.reveal(1, 'C', 'persistent', 'notification')
    const command = h.commands[0].command
    const unread = new Set(['B', 'C'])
    let rail = group === 'sidebar' ? togglePick(NO_PICKS, 'A', 'B') : NO_PICKS
    let tabs = group === 'tabs' ? toggleSelected(NO_SELECTION, 0, 'A', 'B') : NO_SELECTION
    const acked: string[] = []
    const commit = (visit: NavigationVisit, cmd = command) => {
      const read = finishNavigation(cmd, visit, true, () => acked.push(visit.sessionId))
      applyNotificationLanding(read, next => { tabs = next }, next => { rail = next }, id => unread.delete(id))
    }
    commit(v('B'))
    expect(acked).toEqual([])
    commit(v('B'), { ...command, kind: 'visit', sessionId: 'B' })
    commit(v('B'), { ...command, kind: 'replay', sessionId: 'B' })
    expect(acked).toEqual(['B', 'B'])
    expect([...(group === 'sidebar' ? rail : tabs).ids]).toEqual(['A', 'B'])
    expect([...unread]).toEqual(['B', 'C'])
    commit(v('C'))
    expect(acked).toEqual(['B', 'B', 'C'])
    expect(rail.ids.size).toBe(0)
    expect(tabs.ids.size).toBe(0)
    expect([...unread]).toEqual(['B'])
  })

  it('dismisses dialogs before notification navigation takes the keyboard and preserves ordinary reveal behavior', () => {
    const events: string[] = []
    let modal = true
    const actions = {
      dismissDialogs: () => { modal = false; events.push('dismiss') },
      openTab: (id: string) => events.push('open ' + id),
      setView: () => events.push('set view'),
      closeFind: () => events.push('close find'),
      focus: (id: string) => events.push((modal ? 'covered ' : 'focus ') + id)
    }
    const h = harness()
    h.seed()
    h.nav.reveal(2, 'A', 'persistent', 'notification')
    activateNavigation(h.commands[0].command, actions)
    expect(events).toEqual(['dismiss', 'open A', 'focus A'])
    events.length = 0
    h.nav.reveal(1, 'B', 'preview')
    activateNavigation(h.commands[1].command, actions)
    expect(events).toEqual(['open B', 'focus B'])
  })

  it('skips hidden history stops in both directions without erasing the route', async () => {
    const h = harness()
    h.seed()
    for (const window of [1, 2, 3]) h.nav.focused(window)
    h.nav.setHiddenSessions(new Set(['B']))
    h.nav.go(3, -1); await flush(); h.ack()
    expect(h.commands.at(-1)?.command.sessionId).toBe('A')
    expect(h.nav.state.cursor).toBe(0)
    h.nav.go(1, 1); await flush(); h.ack()
    expect(h.commands.at(-1)?.command.sessionId).toBe('C')
    expect(h.nav.state.entries.map((visit) => visit.sessionId)).toEqual(['A', 'B', 'C'])
    expect(h.restores).toEqual([])
  })

  it('keeps the cursor and pending command when a stale hidden reveal or blocked step arrives', () => {
    const h = harness()
    h.seed(); h.nav.focused(1); h.nav.focused(2); h.nav.focused(3)
    h.nav.setHiddenSessions(new Set(['A', 'B']))
    const before = h.nav.state
    h.nav.go(3, -1)
    expect(h.nav.state).toBe(before)
    expect(h.commands).toEqual([])
    h.nav.reveal(3, 'C', 'preview')
    h.nav.reveal(3, 'B', 'preview')
    h.ack()
    expect(h.focuses).toEqual([3])
    expect(h.commands.map((c) => c.command.sessionId)).toEqual(['C'])
    h.nav.report(3, v('B'), true)
    expect(h.nav.state).toBe(before)
  })

  it('cancels a newly hidden terminal replay before its handoff finishes', async () => {
    let finish = (_result: boolean) => {}
    let current = () => true
    const h = harness((_window, _session, isCurrent) => {
      current = isCurrent
      return new Promise((resolve) => { finish = resolve })
    })
    h.seed(); h.nav.focused(1); h.nav.focused(2); h.nav.focused(3)
    h.nav.go(3, -1)
    expect(current()).toBe(true)
    h.nav.setHiddenSessions(new Set(['B']))
    expect(current()).toBe(false)
    expect(h.cancels).toEqual([[2, 1]])
    finish(true); await flush()
    expect(h.commands).toEqual([])
    expect(h.focuses).toEqual([])
    h.nav.go(3, -1); await flush(); h.ack()
    expect(h.commands.at(-1)?.command.sessionId).toBe('A')
  })

  it('ignores late acknowledgments and cached focus visits after a target becomes hidden', () => {
    const h = harness()
    h.seed(); h.nav.focused(1); h.nav.reveal(1, 'B', 'preview')
    const stale = h.commands[0]
    h.nav.setHiddenSessions(new Set(['B']))
    h.ack(stale); h.nav.focused(2)
    expect(h.focuses).toEqual([])
    expect(h.nav.state.entries.map((visit) => visit.sessionId)).toEqual(['A'])
  })

  it('steps over a retired terminal without erasing the route', async () => {
    // A new agent terminal carries a placeholder id until the OS proves which conversation it holds.
    // Reclaimed before that happens, the id names nothing — so Back must pass over it rather than
    // land on a row backed by no conversation. Asserted separately from the hidden case because the
    // two arrive by different routes and only share the skip.
    const h = harness()
    h.seed()
    for (const window of [1, 2, 3]) h.nav.focused(window)
    h.nav.retire('B')
    h.nav.go(3, -1); await flush(); h.ack()
    expect(h.commands.at(-1)?.command.sessionId).toBe('A')
    // The stop survives: deleting entries would shift the cursor under the user.
    expect(h.nav.state.entries.map((visit) => visit.sessionId)).toEqual(['A', 'B', 'C'])
    h.nav.go(1, 1); await flush(); h.ack()
    expect(h.commands.at(-1)?.command.sessionId).toBe('C')
  })

  it('refuses to reveal a retired session or re-record a late report of one', () => {
    const h = harness()
    h.seed()
    for (const window of [1, 2, 3]) h.nav.focused(window)
    h.nav.retire('B')
    const before = h.commands.length
    h.nav.reveal(1, 'B', 'preview')
    expect(h.commands.length).toBe(before)
    // A renderer that has not caught up still names the dead id. Recording it would make a stop
    // nobody can return to the newest one, and Back would then have to skip its way out again.
    h.nav.report(3, v('B'), true)
    expect(h.nav.state.entries.map((visit) => visit.sessionId)).toEqual(['A', 'B', 'C'])
  })

  it('interrupts a navigation already in flight toward a terminal that gets retired', async () => {
    const h = harness()
    h.seed()
    for (const window of [1, 2, 3]) h.nav.focused(window)
    h.nav.go(3, -1); await flush()
    const inFlight = h.commands.at(-1)!
    expect(inFlight.command.sessionId).toBe('B')
    h.nav.retire('B')
    h.ack(inFlight)
    // The target answered a command for a terminal that no longer exists; completing it would focus
    // that window onto a dead row and record the visit.
    expect(h.focuses).toEqual([])
    expect(h.nav.state.entries.map((visit) => visit.sessionId)).toEqual(['A', 'B', 'C'])
  })

  it('drops a retired id from window routing so refocusing cannot resurrect it', () => {
    const h = harness()
    h.seed()
    for (const window of [1, 2, 3]) h.nav.focused(window)
    expect(h.nav.state.entries.map((visit) => visit.sessionId)).toEqual(['A', 'B', 'C'])
    h.nav.retire('B')
    // Window 2's CACHED visit still names B, and `focused` records from that cache rather than from
    // a fresh report — so the report-time guard cannot catch this one. Left uncleared, a refocus
    // truncates Forward and appends the dead id as the newest stop.
    h.nav.focused(2)
    expect(h.nav.state.entries.map((visit) => visit.sessionId)).toEqual(['A', 'B', 'C'])
    expect(h.nav.state.away).toBe(true)
  })

  it('continues complete Back/Forward round trips from any of three windows', async () => {
    const h = harness()
    h.seed()
    for (const id of [1, 2, 3, 1]) h.nav.focused(id)
    expect(h.nav.state.entries.map((e) => e.sessionId)).toEqual(['A', 'B', 'C', 'A'])
    for (const [from, direction] of [[1, -1], [3, -1], [2, -1], [1, 1], [2, 1], [3, 1]] as const) {
      h.nav.go(from, direction); await flush(); h.ack()
    }
    expect(h.focuses).toEqual([3, 2, 1, 2, 3, 1])
    expect(h.restores).toEqual(['B', 'B'])
    expect(h.nav.state.cursor).toBe(3)
    expect(h.nav.state.entries.map((e) => e.sessionId)).toEqual(['A', 'B', 'C', 'A'])
  })

  it('records return to an unchanged local tab after another window was visited', async () => {
    const h = harness()
    h.seed(); h.nav.focused(1); h.nav.focused(2); h.nav.focused(1)
    expect(h.nav.state.entries.map((e) => e.sessionId)).toEqual(['A', 'B', 'A'])
    h.nav.go(1, -1); await flush(); h.ack()
    h.nav.focused(1)
    expect(h.nav.state.entries.map((e) => e.sessionId)).toEqual(['A', 'B', 'A'])
    h.nav.go(1, -1); await flush()
    expect(h.commands.at(-1)?.windowId).toBe(2)
  })

  it('does not record background reports or automatic mode changes', () => {
    const h = harness()
    h.seed(); h.nav.focused(1)
    h.nav.report(2, v('X'), true)
    h.nav.report(1, v('A', 'terminal'), false)
    expect(h.nav.state.entries).toEqual([{ sessionId: 'A', view: 'transcript' }])
    h.nav.report(1, v('A', 'terminal'), true)
    expect(h.nav.state.entries).toEqual([
      { sessionId: 'A', view: 'transcript' }, { sessionId: 'A', view: 'terminal' }
    ])
  })

  it('records a remote reveal once after commitment, preserving preview mode', () => {
    const h = harness()
    h.seed(); h.nav.focused(1)
    h.nav.reveal(1, 'B', 'preview')
    const sent = h.commands.at(-1)!
    expect(sent.command).toMatchObject({ sessionId: 'B', mode: 'preview', view: null, kind: 'visit' })
    expect(h.focuses).toEqual([])
    h.nav.report(2, v('B'), true)
    h.ack(sent); h.ack(sent)
    expect(h.focuses).toEqual([2])
    expect(h.nav.state.entries.map((e) => e.sessionId)).toEqual(['A', 'B'])
  })

  it('acknowledges an already-active destination without duplicating a visit', () => {
    const h = harness()
    h.seed(); h.nav.focused(1)
    h.nav.reveal(2, 'A', 'persistent')
    h.ack()
    expect(h.focuses).toEqual([1])
    expect(h.nav.state.entries).toEqual([{ sessionId: 'A', view: 'transcript' }])
  })

  it('reopens a closed tab locally and does not reconstruct its former window', () => {
    const h = harness()
    h.seed(); h.nav.focused(1); h.nav.focused(2)
    h.owners.delete('A')
    h.nav.go(2, -1)
    expect(h.commands.at(-1)).toMatchObject({ windowId: 2, command: { sessionId: 'A', mode: 'preview' } })
    h.ack()
    expect(h.nav.state.cursor).toBe(0)
  })

  it('falls back to Formatted while preserving recorded visits and Forward', async () => {
    const h = harness(async () => false)
    h.seed(); h.nav.focused(2); h.nav.focused(1)
    h.nav.go(1, -1); await flush()
    expect(h.commands.at(-1)?.command.view).toBe('transcript')
    h.ack()
    expect(h.nav.state.entries).toEqual([
      { sessionId: 'B', view: 'terminal' }, { sessionId: 'A', view: 'transcript' }
    ])
    h.nav.go(2, 1); h.ack()
    expect(h.nav.state.cursor).toBe(1)
  })

  it('supersedes delayed handoffs and stale acknowledgments during rapid navigation', async () => {
    const completions: Array<() => void> = []
    const valid: Array<() => boolean> = []
    const h = harness((_id, _session, current) => {
      valid.push(current)
      return new Promise((resolve) => completions.push(() => resolve(true)))
    })
    h.seed(); h.nav.focused(1); h.nav.focused(2); h.nav.focused(3)
    h.nav.go(3, -1) // B, waiting for handoff
    h.nav.go(3, -1) // A, ready
    const stale = h.commands.at(-1)!
    h.nav.go(3, 1) // B again, a new handoff
    expect(valid[0]()).toBe(false)
    expect(valid[1]()).toBe(true)
    completions[0](); completions[1](); await flush()
    expect(h.commands.map((c) => c.command.sessionId)).toEqual(['A', 'B'])
    h.ack(stale)
    expect(h.focuses).toEqual([])
    h.ack()
    expect(h.focuses).toEqual([2])
    expect(h.nav.state.cursor).toBe(1)
    expect(h.nav.state.entries.map((e) => e.sessionId)).toEqual(['A', 'B', 'C'])
  })

  it('a manual navigation cancels a pending replay and branches from the shared cursor', async () => {
    let finish = (_value: boolean) => {}
    let current = () => true
    const h = harness((_id, _session, guard) => {
      current = guard
      return new Promise((resolve) => { finish = resolve })
    })
    h.seed(); h.nav.focused(2); h.nav.focused(1)
    h.nav.go(1, -1)
    h.nav.intent(1, 1)
    h.nav.report(1, v('D'), true)
    expect(current()).toBe(false)
    finish(true); await flush()
    expect(h.commands).toEqual([])
    expect(h.focuses).toEqual([])
    expect(h.nav.state.entries.map((e) => e.sessionId)).toEqual(['B', 'D'])
    h.nav.report(1, v('E'), true)
    h.nav.intent(1, 3, true)
    expect(h.nav.state.cursor).toBe(2)
  })

  it('ignores a stale foreground snapshot while replay is preparing', async () => {
    let finish = (_value: boolean) => {}
    const h = harness(() => new Promise((resolve) => { finish = resolve }))
    h.seed(); h.nav.focused(1); h.nav.focused(2); h.nav.focused(3)
    h.nav.go(3, -1)
    const history = h.nav.state
    h.nav.report(3, v('C'), true)
    expect(h.nav.state).toBe(history)
    expect(h.nav.state.cursor).toBe(1)
    finish(true); await flush(); h.ack()
    expect(h.nav.state.entries.map((v) => v.sessionId)).toEqual(['A', 'B', 'C'])
  })

  it('re-resolves once if the target closes before acknowledging', () => {
    const h = harness()
    h.seed(); h.nav.focused(1); h.nav.focused(3)
    h.nav.go(3, -1)
    const stale = h.commands.at(-1)!
    h.live.delete(1); h.owners.delete('A'); h.nav.closed(1)
    expect(h.commands.at(-1)).toMatchObject({ windowId: 3, command: { sessionId: 'A' } })
    h.ack(stale); expect(h.focuses).toEqual([])
    h.ack(); expect(h.focuses).toEqual([3])
  })

  it('waits for a booting renderer to subscribe and report before sending activation', () => {
    const h = harness()
    h.nav.report(1, v('A'), true); h.nav.focused(1)
    h.nav.reveal(1, 'B', 'preview')
    expect(h.commands).toEqual([])
    h.nav.focused(2)
    h.nav.report(2, v('B'), true, 5)
    expect(h.commands).toHaveLength(1)
    expect(h.commands[0].command.targetRevision).toBe(5)
    h.ack()
    expect(h.nav.state.entries.map((e) => e.sessionId)).toEqual(['A', 'B'])
  })

  it('tags activation with the destination revision, including newer uncommitted intent', () => {
    const h = harness()
    h.seed(); h.nav.focused(1)
    h.nav.report(1, v('A'), true, 90)
    h.nav.report(2, v('B'), true, 7)
    h.nav.reveal(1, 'B', 'preview')
    expect(h.commands.at(-1)?.command.targetRevision).toBe(7)
    h.nav.intent(2, 8)
    h.nav.reveal(1, 'B', 'preview')
    expect(h.commands.at(-1)?.command.targetRevision).toBe(8)
  })

  it('ignores duplicate and foreign acknowledgments while native focus is still pending', () => {
    const h = harness(undefined, false)
    h.seed(); h.nav.focused(1); h.nav.reveal(1, 'B', 'preview')
    const command = h.commands.at(-1)!.command
    h.nav.complete(3, command.requestId, v('B'))
    expect(h.focuses).toEqual([])
    expect(h.commands).toHaveLength(1)
    h.ack(); h.ack()
    expect(h.focuses).toEqual([2])
    h.nav.focused(2)
    expect(h.nav.state.entries.map((v) => v.sessionId)).toEqual(['A', 'B'])
  })

  it('ignores an old token when two commands target the same window and conversation', () => {
    const h = harness()
    h.seed(); h.nav.focused(1); h.nav.reveal(1, 'B', 'preview')
    const stale = h.commands[0]
    h.nav.reveal(1, 'B', 'preview')
    h.ack(stale)
    expect(h.focuses).toEqual([])
    h.ack()
    expect(h.focuses).toEqual([2])
    expect(h.nav.state.entries.map((v) => v.sessionId)).toEqual(['A', 'B'])
  })

  it('remembers the committed destination view when that window is revisited', () => {
    const h = harness()
    h.seed(); h.nav.focused(1); h.nav.reveal(1, 'B', 'preview'); h.ack()
    h.nav.focused(1); h.nav.focused(2)
    expect(h.nav.state.entries).toEqual([
      { sessionId: 'A', view: 'transcript' }, { sessionId: 'B', view: 'transcript' },
      { sessionId: 'A', view: 'transcript' }, { sessionId: 'B', view: 'transcript' }
    ])
  })

  it('bounds failed activation to one retry', () => {
    const h = harness()
    h.seed(); h.nav.focused(1); h.nav.reveal(1, 'B', 'preview')
    h.nav.complete(2, h.commands.at(-1)!.command.requestId, null)
    expect(h.commands).toHaveLength(2)
    h.nav.complete(2, h.commands.at(-1)!.command.requestId, null)
    expect(h.commands).toHaveLength(2)
    expect(h.focuses).toEqual([])
  })

  it('restarts an in-flight placeholder handoff using the proven identity', async () => {
    const pending: Array<{ id: string; current: () => boolean; finish: () => void }> = []
    const h = harness((_window, id, current) => new Promise((resolve) => {
      pending.push({ id, current, finish: () => resolve(true) })
    }))
    h.seed(); h.nav.focused(2); h.nav.focused(1); h.nav.go(1, -1)
    h.owners.delete('B'); h.owners.set('REAL', 2)
    h.nav.rekey('B', 'REAL')
    expect(pending.map((p) => p.id)).toEqual(['B', 'REAL'])
    expect(pending[0].current()).toBe(false)
    expect(pending[1].current()).toBe(true)
    pending[0].finish(); pending[1].finish(); await flush()
    expect(h.commands).toHaveLength(1)
    expect(h.commands[0].command.sessionId).toBe('REAL')
    h.ack()
    expect(h.nav.state.entries.map((v) => v.sessionId)).toEqual(['REAL', 'A'])
  })

  it('preserves Welcome drift and records no new stop during its Back replay', () => {
    const h = harness()
    h.seed(); h.nav.focused(1); h.nav.report(1, null, true)
    h.nav.go(1, 1); expect(h.commands).toEqual([])
    h.nav.go(1, -1); h.ack()
    expect(h.nav.state.entries.map((e) => e.sessionId)).toEqual(['A'])
    expect(h.nav.state.away).toBe(false)
  })

  it('rekeys all windows and visits but retargets only a focused correction', () => {
    const h = harness()
    h.seed(); h.nav.focused(1); h.nav.focused(2); h.nav.focused(1)
    h.nav.rekey('A', 'REAL')
    h.nav.retarget(2, 'B', 'OTHER')
    expect(h.nav.state.entries.map((e) => e.sessionId)).toEqual(['REAL', 'B', 'REAL'])
    h.nav.retarget(1, 'REAL', 'CORRECTED')
    expect(h.nav.state.entries.map((e) => e.sessionId)).toEqual(['REAL', 'B', 'CORRECTED'])
  })

  it('does not retarget a replay cursor for a correction in the still-background destination', async () => {
    let finish = (_value: boolean) => {}
    const h = harness(() => new Promise((resolve) => { finish = resolve }))
    h.seed(); h.nav.focused(2); h.nav.focused(1)
    h.nav.go(1, -1)
    // The cursor names B, but focus has not left window 1 while its Terminal handoff waits.
    h.nav.retarget(2, 'B', 'OTHER')
    expect(h.nav.state.entries.map((v) => v.sessionId)).toEqual(['B', 'A'])
    finish(false); await flush(); h.ack()
    expect(h.commands.at(-1)?.command.sessionId).toBe('B')
  })

  it('re-resolves when ownership changes while activation is pending', () => {
    const h = harness()
    h.seed(); h.nav.focused(1); h.nav.reveal(1, 'C', 'preview')
    const stale = h.commands.at(-1)!
    h.owners.set('C', 2)
    h.ack(stale)
    expect(h.focuses).toEqual([])
    expect(h.commands.at(-1)?.windowId).toBe(2)
    h.ack()
    expect(h.focuses).toEqual([2])
  })
})

describe('NavigationCoordinator availability', () => {
  // Two visits in one window: Back is available, Forward is not.
  const twoVisits = () => {
    const h = harness()
    h.nav.focused(1)
    h.nav.report(1, v('A'), true)
    h.nav.report(1, v('B'), true)
    return h
  }

  it('starts with nothing available and announces only real changes', () => {
    const h = harness()
    expect(h.nav.availability).toEqual({ back: false, forward: false })
    h.nav.focused(1)
    h.nav.report(1, v('A'), true)
    // One stop: still nowhere to go, so nothing is announced.
    expect(h.changes).toEqual([])
    h.nav.report(1, v('B'), true)
    expect(h.changes).toEqual([{ back: true, forward: false }])
    h.nav.report(1, v('B'), true)
    expect(h.changes).toHaveLength(1)
    expect(h.nav.availability).toEqual({ back: true, forward: false })
  })

  it('announces a step', async () => {
    const h = twoVisits()
    h.nav.go(1, -1)
    expect(h.changes.at(-1)).toEqual({ back: false, forward: true })
    await flush(); h.ack()
    h.nav.go(1, 1)
    expect(h.changes.at(-1)).toEqual({ back: true, forward: false })
  })

  it('announces when hiding a conversation leaves nothing to go back to', () => {
    const h = twoVisits()
    h.nav.setHiddenSessions(new Set(['A']))
    expect(h.changes.at(-1)).toEqual({ back: false, forward: false })
    h.nav.setHiddenSessions(new Set())
    expect(h.changes.at(-1)).toEqual({ back: true, forward: false })
  })

  it('announces when retiring a terminal leaves nothing to go back to', () => {
    const h = twoVisits()
    h.nav.retire('A')
    expect(h.changes.at(-1)).toEqual({ back: false, forward: false })
  })

  it('enables Back on Welcome, which re-centers on the latest visit', () => {
    // One visit has nowhere to go back to; leaving it for Welcome makes it a step back, so the change
    // must be announced. Two visits would have Back on before and after, hiding a missed announcement.
    const h = harness()
    h.nav.focused(1)
    h.nav.report(1, v('A'), true)
    expect(h.nav.availability).toEqual({ back: false, forward: false })
    h.nav.report(1, null, true)
    expect(h.nav.state.away).toBe(true)
    expect(h.changes).toEqual([{ back: true, forward: false }])
  })
})
