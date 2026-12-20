/**
 * Daruma's shared web controls: a DSH-styled dropdown replacing the native
 * <select>, so the settings surface renders in the shell's design language
 * instead of the OS widget set. Styled only through `--dsw-*` tokens, like
 * the shipped primitives.
 */

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { IconCheck, IconChevronDown } from './icons.ts'

type Translate = (key: string) => string

export interface DropdownOption {
  value: string
  label: React.ReactNode
  /** Text the in-dropdown search matches; defaults to the label's plain text. */
  searchText?: string
  disabled?: boolean
}

const surfaceStyle: React.CSSProperties = {
  position: 'fixed',
  zIndex: 1000,
  minWidth: 160,
  maxWidth: 320,
  padding: 4,
  borderRadius: 'var(--dsw-radius-md, 8px)',
  background: 'var(--dsw-alias-bg-layer-2, #fff)',
  border: '0.5px solid var(--dsw-alias-border-l3, rgba(0,0,0,0.12))',
  boxShadow: 'var(--dsw-elevation-prominent, 0 8px 24px rgba(0,0,0,0.12))',
  fontSize: 13,
  color: 'var(--dsw-alias-label-primary, #1a1a1a)',
}

const itemStyle = (active: boolean): React.CSSProperties => ({
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '6px 10px',
  borderRadius: 'var(--dsw-radius-xs, 4px)',
  cursor: 'pointer',
  ...(active
    ? { background: 'var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,0.06))' }
    : {}),
})

const searchStyle: React.CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  marginBottom: 4,
  padding: '6px 10px',
  fontSize: 13,
  borderRadius: 'var(--dsw-radius-xs, 4px)',
  border: '0.5px solid var(--dsw-alias-border-l3, rgba(0,0,0,0.12))',
  background: 'transparent',
  color: 'inherit',
  outline: 'none',
}

/**
 * A DSH-styled dropdown: outline button anchor plus a tokened surface of
 * options, portaled to the document body so the settings column's overflow
 * never clips it. Keyboard: arrows move the highlight, Enter selects,
 * Escape closes; an outside pointerdown closes too.
 */
export function DarumaDropdown(props: {
  value: string
  options: readonly DropdownOption[]
  onChange: (value: string) => void
  placeholder?: string
  searchable?: boolean
  disabled?: boolean
  t: Translate
}): React.JSX.Element {
  const { value, options, onChange, placeholder, searchable, disabled } = props
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [highlight, setHighlight] = useState(0)
  const anchor = useRef<HTMLSpanElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)

  const selected = options.find((option) => option.value === value)
  const needle = query.trim().toLowerCase()
  const visible = needle === '' ? options : options.filter((option) => {
    const text = `${option.label ?? ''} ${option.searchText ?? ''}`.toLowerCase()
    return text.includes(needle)
  })

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (anchor.current?.contains(target) || listRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  useEffect(() => {
    if (open) setHighlight(Math.max(0, visible.findIndex((option) => option.value === value)))
  }, [open, visible, value])

  const rect = anchor.current?.getBoundingClientRect()
  const choose = (option: DropdownOption): void => {
    if (option.disabled || option.value === value) {
      setOpen(false)
      return
    }
    onChange(option.value)
    setOpen(false)
  }

  const onPanelKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setHighlight((current) => Math.min(current + 1, Math.max(0, visible.length - 1)))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setHighlight((current) => Math.max(0, current - 1))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const option = visible[highlight]
      if (option !== undefined) choose(option)
    }
  }

  return (
    <span ref={anchor} style={{ position: 'relative', flex: 1, minWidth: 0, display: 'inline-flex' }}>
      <Button
        variant="outline"
        size="sm"
        disabled={disabled}
        onClick={() => { setOpen((current) => !current); setQuery('') }}
        style={{ width: '100%', justifyContent: 'space-between' }}
      >
        <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {selected ? selected.label : <span style={{ color: 'var(--dsw-alias-label-tertiary, #999)' }}>{placeholder ?? ''}</span>}
        </span>
        {IconChevronDown
          ? <span style={{ flexShrink: 0, opacity: 0.7, display: 'inline-flex' }}><IconChevronDown size={14} /></span>
          : null}
      </Button>
      {open && rect !== undefined && createPortal(
        <div
          ref={listRef}
          style={{ ...surfaceStyle, top: rect.bottom + 4, left: rect.left, maxHeight: 280, overflowY: 'auto' }}
          onKeyDown={onPanelKeyDown}
        >
          {searchable && (
            <input
              autoFocus
              value={query}
              placeholder={props.t('dropdownSearch')}
              onChange={(event) => { setQuery(event.target.value); setHighlight(0) }}
              style={searchStyle}
            />
          )}
          {visible.length === 0 && (
            <div style={{ padding: '6px 10px', color: 'var(--dsw-alias-label-tertiary, #999)', fontSize: 12 }}>
              {props.t('dropdownEmpty')}
            </div>
          )}
          {visible.map((option, index) => (
            <div
              key={option.value}
              role="option"
              aria-selected={option.value === value}
              style={itemStyle(index === highlight)}
              onClick={() => choose(option)}
              onMouseEnter={() => setHighlight(index)}
            >
              <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {option.label}
              </span>
              {option.value === value && IconCheck
                ? <span style={{ flexShrink: 0, display: 'inline-flex' }}><IconCheck size={14} /></span>
                : null}
            </div>
          ))}
        </div>,
        document.body,
      )}
    </span>
  )
}
