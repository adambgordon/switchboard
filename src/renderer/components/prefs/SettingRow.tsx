import { useId, type ReactNode } from 'react'
import { Info } from '../icons'

/** The ids a setting's control uses to name and describe itself. */
export interface SettingIds {
  labelId: string
  captionId?: string
}

interface Props {
  /** The setting's name, as text: the ⓘ's accessible name is built from it. */
  label: string
  /** Drawn in place of `label` when the name needs markup (a key cap); it must read as the same words. */
  labelContent?: ReactNode
  /** A longer explanation, kept behind an ⓘ as a wide tooltip. */
  tip?: string
  /** A one-line explanation under the label, for a label that is ambiguous on its own. */
  caption?: ReactNode
  /** Dims the label; the control carries its own disabled state. */
  disabled?: boolean
  /** A control too wide to sit beside its label (a slider, a picker) goes under it instead. */
  stacked?: boolean
  children: (ids: SettingIds) => ReactNode
}

/**
 * One row of a Preferences page: the label (with an optional ⓘ and caption) on the left, the control
 * on the right, the way macOS System Settings lays out a list of settings. The control is a render
 * prop so it can point its accessible name at the label and its description at the caption.
 */
export function SettingRow({ label, labelContent, tip, caption, disabled, stacked, children }: Props) {
  const id = useId()
  const labelId = `${id}label`
  const captionId = caption ? `${id}caption` : undefined
  const title = (
    <div className="sb-setting-title">
      <span id={labelId}>{labelContent ?? label}</span>
      {tip && <InfoTip label={label} tip={tip} />}
    </div>
  )
  const description = caption && (
    <div className="sb-setting-desc" id={captionId}>
      {caption}
    </div>
  )
  const control = children({ labelId, captionId })
  const className = `sb-setting${stacked ? '' : ' sb-setting-row'}`
  if (stacked) {
    return (
      <div className={className} aria-disabled={disabled || undefined}>
        {title}
        {control}
        {description}
      </div>
    )
  }
  return (
    <div className={className} aria-disabled={disabled || undefined}>
      <div className="sb-setting-text">
        {title}
        {description}
      </div>
      <div className="sb-setting-control">{control}</div>
    </div>
  )
}

/** The ⓘ beside a setting's label. The tooltip shows on hover; the hidden copy gives it a description. */
export function InfoTip({ label, tip }: { label: string; tip: string }) {
  const id = useId()
  return (
    <>
      <button
        type="button"
        className="sb-info"
        data-tip={tip}
        data-tip-wide
        aria-label={`About ${label}`}
        aria-describedby={id}
      >
        <Info size={13} />
      </button>
      <span id={id} className="sb-sr-only">
        {tip}
      </span>
    </>
  )
}
