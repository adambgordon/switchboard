import { useCallback, useEffect, useId, useState } from 'react'
import { AGENTS } from '@shared/types'
import type { NotificationPreferences, NotificationSettingsState } from '@shared/notifications'
import { newestRevision } from '../lib/snapshotSync'
import { SettingRow } from './prefs/SettingRow'
import { Toggle } from './prefs/Toggle'
import { RadioList } from './prefs/RadioList'

type Detail = NotificationPreferences['detail']

const EVENTS = [
  {
    key: 'needsInput',
    label: 'Needs input',
    tip: 'A banner when either agent asks a question, Claude Code wants a plan approved, or Codex asks for approval. Banners come only from Switchboard terminals you aren’t looking at.'
  },
  {
    key: 'turnFinished',
    label: 'Turn finished',
    tip: 'A banner when Claude Code or Codex finishes its reply. Banners come only from Switchboard terminals you aren’t looking at.'
  }
] as const

const DETAILS: readonly { value: Detail; label: string }[] = [
  { value: 'generic', label: 'Generic' },
  { value: 'title', label: 'Conversation title' },
  { value: 'preview', label: 'Message preview' }
]

// The example banner's lines, built the way main builds a real one: the title names the agent and the
// event, then the conversation title and the excerpt follow as the detail allows. It shows a question
// unless only finished turns are on.
const EXAMPLE_CONVERSATION = 'Calendar export'
const EXAMPLES = {
  needsInput: { title: `${AGENTS.codex.assistantLabel} needs input`, preview: 'Should the export include all-day events?' },
  turnFinished: { title: `${AGENTS.codex.assistantLabel} finished a turn`, preview: 'The export now includes all-day events.' }
}

function accessHint(permission: NotificationSettingsState['permission']) {
  if (permission === 'unavailable') return 'macOS notification delivery is available in the installed Switchboard app.'
  if (permission === 'denied') return 'Allow Switchboard Notifications in System Settings → Notifications, then check access.'
  if (permission === 'notDetermined') return 'Allow Switchboard Notifications when macOS asks.'
  return 'Manage banners and sound in System Settings → Notifications → Switchboard Notifications.'
}

/** A drawing of the banner the current choice produces, in the shape macOS gives one. */
function ExampleBanner({ id, prefs }: { id: string; prefs: NotificationPreferences }) {
  const { title, preview } = !prefs.needsInput && prefs.turnFinished ? EXAMPLES.turnFinished : EXAMPLES.needsInput
  const body = prefs.detail === 'generic' ? [] : prefs.detail === 'title' ? [EXAMPLE_CONVERSATION] : [EXAMPLE_CONVERSATION, preview]
  return (
    <div className="sb-banner" id={id} role="img" aria-label={['Example banner', title, ...body].join('. ')}>
      <span className="sb-banner-icon" aria-hidden="true">
        <span className="sb-banner-icon-dot" />
      </span>
      <div className="sb-banner-text" aria-hidden="true">
        <div className="sb-banner-head">
          <span className="sb-banner-title">{title}</span>
          <span className="sb-banner-time">now</span>
        </div>
        {body.map((line) => (
          <div className="sb-banner-body" key={line}>
            {line}
          </div>
        ))}
      </div>
    </div>
  )
}

/** The Notifications page of Preferences. */
export default function NotificationSettings() {
  const [state, setState] = useState<NotificationSettingsState | null>(null)
  const [checking, setChecking] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [testedRevision, setTestedRevision] = useState<number | null>(null)
  const ids = useId()
  const apply = useCallback((next: NotificationSettingsState) => {
    setState((current) => newestRevision(current, next))
    setProblem(null)
  }, [])

  useEffect(() => {
    let alive = true
    const refresh = () => {
      void window.api.getNotificationSettings().then(
        (next) => { if (alive) apply(next) },
        () => { if (alive) setProblem('Couldn’t check notification settings.') }
      )
    }
    const stopSettings = window.api.onNotificationSettingsChanged(apply)
    const stopFocus = window.api.onWindowFocusChanged((focused) => {
      if (focused) refresh()
    })
    refresh()
    return () => {
      alive = false
      stopSettings()
      stopFocus()
    }
  }, [apply])

  async function request(action: 'test' | 'check' | Partial<NotificationPreferences>) {
    const nativeAction = typeof action === 'string'
    if (nativeAction) setChecking(true)
    setProblem(null)
    setTestedRevision(null)
    try {
      let next: NotificationSettingsState
      if (action === 'test') next = await window.api.sendTestNotification()
      else if (action === 'check') next = await window.api.getNotificationSettings(true)
      else next = await window.api.updateNotificationPreferences(action)
      apply(next)
      if (action === 'test' && next.permission === 'authorized' && !next.error) setTestedRevision(next.revision)
    } catch {
      setProblem(action === 'test' ? 'Couldn’t request the test notification.' : 'Couldn’t update notification settings.')
    } finally {
      if (nativeAction) setChecking(false)
    }
  }

  const prefs = state?.preferences
  const enabled = !!prefs && (prefs.needsInput || prefs.turnFinished)
  const denied = state?.permission === 'denied'
  const unavailable = state?.permission === 'unavailable'
  const error = problem ?? state?.error
  const status = error || (state && enabled && testedRevision === state.revision ? 'Test notification requested.' : '')
  const detailId = `${ids}detail`
  const exampleId = `${ids}example`
  const privacyId = `${ids}privacy`

  return (
    <div className="sb-modal-group">
      {!state && !error && <div className="sb-setting-desc">Loading notification settings…</div>}
      {prefs && EVENTS.map(({ key, label, tip }) => (
        <SettingRow key={key} label={label} tip={tip}>
          {({ labelId }) => (
            <Toggle checked={prefs[key]} labelledBy={labelId} onChange={(value) => void request({ [key]: value })} />
          )}
        </SettingRow>
      ))}
      {prefs && (
        <div className="sb-setting sb-banner-setting">
          <div className="sb-banner-choice">
            <div className="sb-setting-title" id={detailId}>Banner detail</div>
            <RadioList options={DETAILS} value={prefs.detail} labelledBy={detailId}
              describedBy={`${exampleId} ${privacyId}`} onChange={(detail) => void request({ detail })} />
            <div className="sb-setting-desc" id={privacyId}>
              {prefs.detail === 'preview' && 'Previews include an excerpt of the question or final reply when available. '}
              macOS controls what appears on the lock screen.
            </div>
          </div>
          <ExampleBanner id={exampleId} prefs={prefs} />
        </div>
      )}
      {(enabled || error) && (
        <SettingRow
          label="macOS permission"
          caption={
            <>
              {enabled && state && <div>{accessHint(state.permission)}</div>}
              <div role="status" className="sb-notification-status">{status}</div>
            </>
          }
        >
          {() => (
            <div className="sb-notification-actions">
              {enabled && (
                <button type="button" className="sb-setting-btn" disabled={checking || denied || unavailable}
                  onClick={() => void request('test')}>Send test notification</button>
              )}
              {(error || (enabled && denied)) && (
                <button type="button" className="sb-setting-btn" disabled={checking}
                  onClick={() => void request('check')}>Check access</button>
              )}
            </div>
          )}
        </SettingRow>
      )}
    </div>
  )
}
