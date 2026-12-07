import { useId } from 'react'

interface Props<T extends string> {
  options: readonly { value: T; label: string }[]
  value: T
  onChange: (value: T) => void
  labelledBy: string
  describedBy?: string
}

/**
 * Choices stacked one per line, as native radios, so the arrow keys move between them. Restyled to
 * an ink dot; for more choices, or longer ones, than a segmented control holds.
 */
export function RadioList<T extends string>({ options, value, onChange, labelledBy, describedBy }: Props<T>) {
  const name = useId()
  return (
    <fieldset className="sb-radios" role="radiogroup" aria-labelledby={labelledBy} aria-describedby={describedBy}>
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
        </label>
      ))}
    </fieldset>
  )
}
