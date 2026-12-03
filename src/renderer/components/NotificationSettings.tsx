import { Fragment, useCallback, useEffect, useState } from 'react'
import type { NotificationPreferences, NotificationSettingsState } from '@shared/notifications'
import { newestRevision } from '../lib/snapshotSync'

const EVENTS = [
  {
    key: 'needsInput', label: 'Needs input',
    description: 'Get a banner for questions from either agent, plan approvals in Claude Code, and approval requests in Codex.'
  },
  {
    key: 'turnFinished', label: 'Turn finished',
    description: 'Get a banner when Claude Code or Codex finishes its reply.'
  }
] as const

const ON_OFF = [{ value: true, label: 'On' }, { value: false, label: 'Off' }] as const
const DETAILS = [
  { value: 'generic', label: 'Generic' },
  { value: 'title', label: 'Conversation title' },
  { value: 'preview', label: 'Message preview' }
] as const

function Choices<T extends string | boolean>({ label, describedBy, options, selected, choose }: {
  label: string
  describedBy: string
  options: readonly { value: T; label: string }[]
  selected: T
  choose: (value: T) => void
}) {
  return (
    <div className="sb-seg sb-notification-choices" role="radiogroup" aria-label={label} aria-describedby={describedBy}>
      {options.map(({ value, label: text }) => (
        <label key={String(value)} className={`sb-seg-btn${selected === value ? ' active' : ''}`}>
          <input type="radio" name={label} checked={selected === value}
            onChange={() => choose(value)} />
          {text}
        </label>
      ))}
    </div>
  )
}

function accessHint(permission: NotificationSettingsState['permission']) {
  if (permission === 'unavailable') return 'macOS notification delivery is available in the installed Switchboard app.'
  if (permission === 'denied') return 'Allow Switchboard Notifications in System Settings → Notifications, then check access.'
  if (permission === 'notDetermined') return 'Allow Switchboard Notifications when macOS asks.'
  return 'Manage banners and sound in System Settings → Notifications → Switchboard Notifications.'
}

export default function NotificationSettings() {
  const [state, setState] = useState<NotificationSettingsState | null>(null)
  const [checking, setChecking] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [testedRevision, setTestedRevision] = useState<number | null>(null)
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
  const enabled = prefs && (prefs.needsInput || prefs.turnFinished)
  const denied = state?.permission === 'denied'
  const unavailable = state?.permission === 'unavailable'
  const error = problem ?? state?.error

  return (
    <div className="sb-setting" role="group" aria-labelledby="sb-notifications-title">
      <div className="sb-setting-title" id="sb-notifications-title">Notifications</div>
      {prefs && <>
        <div className="sb-setting-desc">Get macOS notifications for Switchboard terminals you aren’t viewing.</div>
        {EVENTS.map(({ key, label, description }) => (
          <Fragment key={key}>
            <div className="sb-notification-row">
              <span>{label}</span>
              <Choices label={label} describedBy={`sb-notification-${key}-desc`} options={ON_OFF} selected={prefs[key]}
                choose={(value) => void request({ [key]: value })} />
            </div>
            <div className="sb-setting-desc" id={`sb-notification-${key}-desc`}>{description}</div>
          </Fragment>
        ))}
        <div className="sb-notification-label">Banner detail</div>
        <Choices label="Banner detail" describedBy="sb-banner-example sb-banner-privacy" options={DETAILS} selected={prefs.detail}
          choose={(detail) => void request({ detail })} />
        <div className="sb-setting-desc" id="sb-banner-example">
          <div>Example banner</div>
          <div className="sb-beta-callout">
            <div>
              <strong>Codex needs input</strong>
              {prefs.detail !== 'generic' && <div>Calendar export</div>}
              {prefs.detail === 'preview' && <div>Should the export include all-day events?</div>}
            </div>
          </div>
        </div>
        <div className="sb-setting-desc" id="sb-banner-privacy">
          {prefs.detail === 'preview' && 'Previews include an excerpt of the question or final reply when available. '}
          macOS controls what appears on the lock screen.
        </div>
      </>}
      {enabled && state && <div className="sb-setting-desc">{accessHint(state.permission)}</div>}
      {(enabled || error) && <div className="sb-notification-actions">
        {enabled && <button type="button" className="sb-setting-btn" disabled={checking || denied || unavailable}
          onClick={() => void request('test')}>Send test notification</button>}
        {(error || (enabled && denied)) && <button type="button" className="sb-setting-btn" disabled={checking}
          onClick={() => void request('check')}>Check access</button>}
      </div>}
      <div role="status" className="sb-setting-desc sb-notification-status">
        {error || (!state ? 'Loading notification settings…'
          : enabled && testedRevision === state.revision ? 'Test notification requested.' : '')}
      </div>
    </div>
  )
}
