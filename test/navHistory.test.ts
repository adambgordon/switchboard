import { describe, expect, it } from 'vitest'
import { EMPTY_HISTORY, historyReducer, stepAvailability, type HistoryAction } from '../src/main/navigationHistory'

const run = (actions: HistoryAction[]) => actions.reduce(historyReducer, EMPTY_HISTORY)
const visit = (sessionId: string): HistoryAction => ({ type: 'visit', visit: { sessionId } })

describe('app navigation history', () => {
  it('collapses consecutive visits to one conversation', () => {
    // Each action builds a fresh visit object, so only a comparison by conversation id collapses them.
    const state = run([visit('A'), visit('A'), visit('A'), visit('B'), visit('A')])
    expect(state).toEqual({
      entries: [{ sessionId: 'A' }, { sessionId: 'B' }, { sessionId: 'A' }],
      cursor: 2, away: false
    })
    expect(historyReducer(state, visit('A'))).toBe(state)
  })

  it('walks backward and forward without changing the log', () => {
    const initial = run([visit('A'), visit('B'), visit('C')])
    const back = historyReducer(initial, { type: 'step', direction: -1 })
    expect(back.cursor).toBe(1)
    expect(back.entries).toBe(initial.entries)
    const forward = historyReducer(back, { type: 'step', direction: 1 })
    expect(forward).toEqual(initial)
  })

  it('clamps at the ends and remains inert before the first visit', () => {
    expect(historyReducer(EMPTY_HISTORY, { type: 'step', direction: -1 })).toBe(EMPTY_HISTORY)
    expect(historyReducer(EMPTY_HISTORY, { type: 'step', direction: 1 })).toBe(EMPTY_HISTORY)
    const one = run([visit('A')])
    expect(historyReducer(one, { type: 'step', direction: -1 })).toBe(one)
    expect(historyReducer(one, { type: 'step', direction: 1 })).toBe(one)
  })

  it('truncates Forward only when a new visit branches after Back', () => {
    const state = run([visit('A'), visit('B'), visit('C'), { type: 'step', direction: -1 }, visit('D')])
    expect(state.entries.map((v) => v.sessionId)).toEqual(['A', 'B', 'D'])
    expect(state.cursor).toBe(2)
  })

  it('leaves Forward intact when the current stop is re-reported', () => {
    const state = run([visit('A'), visit('B'), { type: 'step', direction: -1 }])
    expect(historyReducer(state, visit('A'))).toBe(state)
    expect(state.entries.map((v) => v.sessionId)).toEqual(['A', 'B'])
  })

  it('Welcome is a drift: Back re-centers, Forward waits, and no stop is added', () => {
    const state = run([visit('A'), visit('B'), { type: 'home' }])
    expect(state.entries.map((v) => v.sessionId)).toEqual(['A', 'B'])
    expect(state.away).toBe(true)
    expect(historyReducer(state, { type: 'home' })).toBe(state)
    expect(historyReducer(state, { type: 'step', direction: 1 })).toBe(state)
    const centered = historyReducer(state, { type: 'step', direction: -1 })
    expect(centered.cursor).toBe(1)
    expect(centered.away).toBe(false)
    expect(historyReducer(centered, { type: 'step', direction: -1 }).cursor).toBe(0)
  })

  it('rekeys every placeholder visit without losing the cursor', () => {
    const state = run([visit('PH'), visit('B'), visit('PH'), { type: 'rekey', from: 'PH', to: 'S' }])
    expect(state.entries).toEqual([{ sessionId: 'S' }, { sessionId: 'B' }, { sessionId: 'S' }])
    expect(state.cursor).toBe(2)
  })

  it('corrections retarget only the current visit, keeping earlier conversation visits', () => {
    const state = run([visit('A'), visit('B'), visit('A'), { type: 'retarget', from: 'A', to: 'S' }])
    expect(state.entries).toEqual([{ sessionId: 'A' }, { sessionId: 'B' }, { sessionId: 'S' }])
    expect(historyReducer(state, { type: 'retarget', from: 'A', to: 'X' })).toBe(state)
    const away = historyReducer(state, { type: 'home' })
    expect(historyReducer(away, { type: 'retarget', from: 'S', to: 'X' })).toBe(away)
  })

  it('ignores missing and same-id identity changes', () => {
    const state = run([visit('A')])
    expect(historyReducer(state, { type: 'rekey', from: 'absent', to: 'B' })).toBe(state)
    expect(historyReducer(state, { type: 'rekey', from: 'A', to: 'A' })).toBe(state)
    expect(historyReducer(state, { type: 'retarget', from: 'A', to: 'A' })).toBe(state)
  })
})

describe('stepAvailability', () => {
  const none = () => false
  const among = (...ids: string[]) => (sessionId: string) => ids.includes(sessionId)
  const back: HistoryAction = { type: 'step', direction: -1 }
  const home: HistoryAction = { type: 'home' }

  it('offers nothing before the first visit', () => {
    expect(stepAvailability(EMPTY_HISTORY, none)).toEqual({ back: false, forward: false })
  })

  it('follows the cursor through the log', () => {
    const atEnd = run([visit('A'), visit('B'), visit('C')])
    expect(stepAvailability(atEnd, none)).toEqual({ back: true, forward: false })
    const middle = historyReducer(atEnd, back)
    expect(stepAvailability(middle, none)).toEqual({ back: true, forward: true })
    const start = historyReducer(middle, back)
    expect(stepAvailability(start, none)).toEqual({ back: false, forward: true })
  })

  it('does not count the stop the cursor is on', () => {
    // The cursor's own entry is reachable here, so counting it would wrongly enable Back.
    const state = run([visit('A'), visit('B')])
    expect(stepAvailability(state, among('A'))).toEqual({ back: false, forward: false })
  })

  it('looks past every unreachable stop, not just the nearest', () => {
    const state = run([visit('A'), visit('B'), visit('C'), visit('D')])
    expect(stepAvailability(state, among('C')).back).toBe(true)
    expect(stepAvailability(state, among('B', 'C')).back).toBe(true)
    expect(stepAvailability(state, among('A', 'B', 'C')).back).toBe(false)
    const first = historyReducer(historyReducer(historyReducer(state, back), back), back)
    expect(stepAvailability(first, among('B')).forward).toBe(true)
    expect(stepAvailability(first, among('B', 'C', 'D')).forward).toBe(false)
  })

  it('does not count a neighboring stop that names the current conversation', () => {
    // A placeholder proven to be B leaves two B stops side by side; stepping onto the other shows no change.
    const state = run([visit('A'), visit('B'), visit('PH'), { type: 'rekey', from: 'PH', to: 'B' }])
    expect(state.entries.map((v) => v.sessionId)).toEqual(['A', 'B', 'B'])
    expect(stepAvailability(state, none).back).toBe(true)
    expect(stepAvailability(state, among('A')).back).toBe(false)
    expect(stepAvailability(historyReducer(state, back), none).forward).toBe(false)
    // From Welcome nothing is on screen, so Back can re-center on a B stop.
    expect(stepAvailability(historyReducer(state, home), among('A')).back).toBe(true)
  })

  it('from Welcome, Back can land on the cursor’s own stop and Forward waits', () => {
    const away = run([visit('A'), visit('B'), visit('C'), back, home])
    expect(away.cursor).toBe(1)
    // C lies ahead of the cursor, but Forward from Welcome goes nowhere.
    expect(stepAvailability(away, none)).toEqual({ back: true, forward: false })
    // Only B is reachable at or before the cursor: Back re-centers on it.
    expect(stepAvailability(away, among('A')).back).toBe(true)
    expect(stepAvailability(away, among('A', 'B')).back).toBe(false)
  })
})
