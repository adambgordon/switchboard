import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Check, Chevron } from '../icons'

export interface PopupOption<T> {
  value: T
  label: string
  icon?: ReactNode
}

interface Props<T> {
  options: readonly PopupOption<T>[]
  value: T
  onChange: (value: T) => void
  labelledBy: string
  describedBy?: string
  disabled?: boolean
  /** Explains a disabled menu on hover. It hangs on the wrapper, since the disabled button passes
   *  the pointer through to it. */
  disabledTip?: string
}

// Space between the button and the list, and the least room kept from the window's edge.
const GAP = 4
const MARGIN = 8

/**
 * A pop-up button: shows the current choice and opens a list of the others, drawn like the app's
 * context menus. The list owns the keyboard while open — the arrows move, Enter or Space chooses, and
 * Esc closes the list alone, never the dialog around it.
 */
export function PopupMenu<T extends string>({
  options,
  value,
  onChange,
  labelledBy,
  describedBy,
  disabled,
  disabledTip
}: Props<T>) {
  const id = useId()
  const buttonRef = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const [place, setPlace] = useState<{ top: number; left: number; minWidth: number } | null>(null)
  const selected = Math.max(0, options.findIndex((o) => o.value === value))
  const current = options[selected]

  const show = (index: number): void => {
    setActive(index)
    setOpen(true)
  }
  const close = (refocus: boolean): void => {
    setOpen(false)
    setPlace(null)
    if (refocus) buttonRef.current?.focus()
  }
  const choose = (index: number): void => {
    const option = options[index]
    close(true)
    if (option && option.value !== value) onChange(option.value)
  }

  // Placed after the list renders, since its height decides the side: below the button when it fits,
  // otherwise above. Its right edge meets the button's, since a setting's control sits at the row's
  // right, so a list wider than the button grows toward the label. Fixed positioning lets it escape
  // the page's scroll clip.
  useLayoutEffect(() => {
    if (!open || !buttonRef.current || !listRef.current) return
    const button = buttonRef.current.getBoundingClientRect()
    const list = listRef.current.getBoundingClientRect()
    const width = Math.max(list.width, button.width)
    const fitsBelow = button.bottom + GAP + list.height <= window.innerHeight - MARGIN
    setPlace({
      top: fitsBelow ? button.bottom + GAP : Math.max(MARGIN, button.top - GAP - list.height),
      left: Math.max(MARGIN, Math.min(button.right - width, window.innerWidth - MARGIN - width)),
      // The width it was placed with: the menu's own CSS minimum can exceed the button, and a smaller
      // inline minimum would let the list shrink away from the button's right edge.
      minWidth: width
    })
  }, [open])
  // Focus waits for the placement: a list still hidden for measuring cannot take it.
  useLayoutEffect(() => {
    if (place) listRef.current?.focus()
  }, [place])

  // A press anywhere else, a scroll that would leave the list behind its button, or the window losing
  // focus closes it without choosing. Only a scroller holding the button moves it: one elsewhere, such
  // as a live transcript behind the dialog, leaves the list in place.
  useEffect(() => {
    if (!open) return
    const outside = (e: Event): void => {
      const target = e.target instanceof Node ? e.target : null
      if (target && (listRef.current?.contains(target) || buttonRef.current?.contains(target))) return
      close(false)
    }
    const scrolled = (e: Event): void => {
      if (e.target instanceof Node && !e.target.contains(buttonRef.current)) return
      close(false)
    }
    const dismiss = (): void => close(false)
    document.addEventListener('mousedown', outside, true)
    window.addEventListener('scroll', scrolled, true)
    window.addEventListener('resize', dismiss)
    window.addEventListener('blur', dismiss)
    return () => {
      document.removeEventListener('mousedown', outside, true)
      window.removeEventListener('scroll', scrolled, true)
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('blur', dismiss)
    }
  }, [open])

  const onButtonKey = (e: KeyboardEvent): void => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      show(selected)
    } else if (open && e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      close(true)
    }
  }

  const onListKey = (e: KeyboardEvent): void => {
    const last = options.length - 1
    let handled = true
    if (e.key === 'ArrowDown') setActive((i) => Math.min(last, i + 1))
    else if (e.key === 'ArrowUp') setActive((i) => Math.max(0, i - 1))
    else if (e.key === 'Home') setActive(0)
    else if (e.key === 'End') setActive(last)
    else if (e.key === 'Enter') choose(active)
    else if (e.key === ' ') {
      // Chosen on release (onListKeyUp); the press is only swallowed, so the page doesn't scroll.
    }
    // Stopped here so the window's handler, which closes Preferences on Esc, never sees it.
    else if (e.key === 'Escape' || e.key === 'Tab') close(true)
    else handled = false
    if (handled) {
      e.preventDefault()
      e.stopPropagation()
    }
  }

  // Space chooses when released, not pressed: choosing hands focus back to the button, and a button
  // activates on Space's release, so choosing on the press would reopen the list at once.
  const onListKeyUp = (e: KeyboardEvent): void => {
    if (e.key !== ' ') return
    e.preventDefault()
    choose(active)
  }

  return (
    <span className="sb-popup-wrap" data-tip={disabled ? disabledTip : undefined} data-tip-wide>
      <button
        ref={buttonRef}
        type="button"
        className="sb-popup"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? `${id}list` : undefined}
        aria-labelledby={`${labelledBy} ${id}value`}
        aria-describedby={describedBy}
        disabled={disabled}
        onClick={() => (open ? close(false) : show(selected))}
        onKeyDown={onButtonKey}
      >
        {current?.icon}
        <span id={`${id}value`} className="sb-popup-value">
          {current?.label}
        </span>
        <Chevron size={12} className="sb-popup-chevron" />
      </button>
      {open && (
        <div
          ref={listRef}
          id={`${id}list`}
          role="listbox"
          tabIndex={-1}
          aria-labelledby={labelledBy}
          aria-activedescendant={`${id}option${active}`}
          className="sb-ctxmenu sb-popup-menu"
          style={
            place
              ? { top: place.top, left: place.left, minWidth: place.minWidth }
              : { top: 0, left: 0, visibility: 'hidden' }
          }
          onKeyDown={onListKey}
          onKeyUp={onListKeyUp}
        >
          {options.map((o, i) => (
            <div
              key={o.value}
              id={`${id}option${i}`}
              role="option"
              aria-selected={o.value === value}
              className={`sb-ctxmenu-item sb-popup-option${i === active ? ' active' : ''}`}
              onMouseMove={() => setActive(i)}
              onClick={() => choose(i)}
            >
              {o.icon}
              <span className="sb-popup-label">{o.label}</span>
              <span className="sb-popup-check">{o.value === value && <Check size={13} />}</span>
            </div>
          ))}
        </div>
      )}
    </span>
  )
}
