interface Props {
  checked: boolean
  onChange: (value: boolean) => void
  /** The id of the visible label that names the switch. */
  labelledBy: string
  describedBy?: string
  disabled?: boolean
}

/**
 * An on/off switch. On is drawn in ink, never cobalt: cobalt means a session is alive, and a
 * preference being on is not that. A native button, so Space and Enter flip it and it takes focus.
 */
export function Toggle({ checked, onChange, labelledBy, describedBy, disabled }: Props) {
  return (
    <button
      type="button"
      role="switch"
      className="sb-toggle"
      aria-checked={checked}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="sb-toggle-knob" aria-hidden="true" />
    </button>
  )
}
