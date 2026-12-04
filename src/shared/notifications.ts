export interface NotificationPreferences {
  needsInput: boolean
  turnFinished: boolean
  detail: 'generic' | 'title' | 'preview'
}

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  needsInput: false,
  turnFinished: false,
  detail: 'title'
}

export type NotificationPermission = 'unknown' | 'notDetermined' | 'denied' | 'authorized' | 'unavailable'

export interface NotificationSettingsState {
  preferences: NotificationPreferences
  permission: NotificationPermission
  error: string | null
  revision: number
}
