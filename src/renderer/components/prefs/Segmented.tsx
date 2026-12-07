import type { ReactNode } from 'react'

interface Option<T> {
  value: T
  label: ReactNode
}

interface Props<T> {
  options: readonly Option<T>[]
  value: T
  onChange: (value: T) => void
  labelledBy: string
  describedBy?: string
  disabled?: boolean
  /** Explains a disabled control on hover. It hangs on the group, since disabled buttons pass the
   *  pointer through to it (see `.sb-seg-btn:disabled`). */
  disabledTip?: string
}

/** Two or three short, mutually exclusive choices, side by side. */
export function Segmented<T extends string | boolean>({
  options,
  value,
  onChange,
  labelledBy,
  describedBy,
  disabled,
  disabledTip
}: Props<T>) {
  return (
    <div
      className="sb-seg"
      role="radiogroup"
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      aria-disabled={disabled || undefined}
      data-tip={disabled ? disabledTip : undefined}
    >
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          disabled={disabled}
          className={`sb-seg-btn${value === o.value ? ' active' : ''}`}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}
