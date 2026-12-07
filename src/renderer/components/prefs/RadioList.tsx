import { useId, type ReactNode } from 'react'

interface Props<T extends string> {
  /** `hint` follows the label, e.g. the key that applies the choice. */
  options: readonly { value: T; label: string; hint?: ReactNode }[]
  value: T
  onChange: (value: T) => void
  labelledBy: string
  describedBy?: string
  disabled?: boolean
  /** Explains a disabled list on hover. It hangs on the group, since disabled radios pass the pointer
   *  through to it (see `.sb-radio input:disabled`). */
  disabledTip?: string
}

/**
 * Choices stacked one per line, as native radios, so the arrow keys move between them. Restyled to
 * an ink dot.
 */
export function RadioList<T extends string>({
  options,
  value,
  onChange,
  labelledBy,
  describedBy,
  disabled,
  disabledTip
}: Props<T>) {
  const name = useId()
  return (
    <fieldset
      className="sb-radios"
      role="radiogroup"
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      disabled={disabled}
      data-tip={disabled ? disabledTip : undefined}
    >
      {options.map((o) => (
        <label key={o.value} className="sb-radio">
          <input
            type="radio"
            name={name}
            value={o.value}
            checked={value === o.value}
            onChange={() => onChange(o.value)}
          />
          <span>{o.label}</span>
          {o.hint}
        </label>
      ))}
    </fieldset>
  )
}
