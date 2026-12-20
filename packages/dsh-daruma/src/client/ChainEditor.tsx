/**
 * ChainEditor: the failover-chain editor for the settings page.
 *
 * Mirrors the shipped model-list editor's interaction: rows are dragged by
 * their whole body with a six-dot grip mark at their start, a custom drag
 * preview follows the pointer, and a drop indicator line shows where the row
 * lands (before/after the hovered half). The add-form is a DSH-styled
 * provider/model dropdown pair over the models the host can discover.
 *
 * The chain persists through the `/dsh-daruma` channel and is pushed into the
 * recovery engine without a restart, so an edit applies to the next failover.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { CandidateView, ChainEntryView, DarumaApi, StatusView } from './api.ts'
import { DarumaDropdown, type DropdownOption } from './ui.tsx'
import { IconDragDots, IconPlus, IconSave, IconTrash } from './icons.ts'

type Translate = (key: string) => string

/**
 * Offscreen row snapshot for the native drag image (the same trick the
 * shipped model-list editor's `useRowDragPreview` plays, inlined so the
 * plugin does not depend on a primitives generation that carries it).
 * @returns the appended preview node; drag end removes it.
 */
function startDragPreview(event: React.DragEvent<HTMLElement>, row: HTMLElement): HTMLElement {
  const rect = row.getBoundingClientRect()
  const copy = row.cloneNode(true) as HTMLElement
  copy.removeAttribute('data-row-key')
  copy.style.width = `${String(rect.width)}px`
  const image = row.ownerDocument.createElement('div')
  image.style.cssText = `position:fixed;top:0;left:0;width:${String(-rect.width)}px;height:${String(rect.height)}px;opacity:0.9;pointer-events:none;z-index:-1`
  image.setAttribute('aria-hidden', 'true')
  image.append(copy)
  row.ownerDocument.body.append(image)
  try {
    event.dataTransfer.setDragImage(image, event.clientX - rect.left, event.clientY - rect.top)
  } catch {
    image.remove()
  }
  return image
}

const sectionStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '8px',
  padding: '12px 0',
  fontSize: '13px',
}

const rowStyle: React.CSSProperties = {
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  gap: '8px',
  padding: '6px 8px',
  borderRadius: 'var(--dsw-radius-sm, 8px)',
  // A button-like outline: the same inset stroke the shipped Button.outline
  // draws, so the row reads as a control in both themes.
  border: '0.5px solid var(--dsw-alias-border-l3, rgba(0,0,0,0.12))',
  background: 'transparent',
}

/** Pointer-hover wash, matching Button.ghost's hover fill. */
const rowHoverStyle: React.CSSProperties = {
  background: 'var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,0.06))',
}

const gripStyle: React.CSSProperties = {
  display: 'inline-flex',
  flexShrink: 0,
  cursor: 'grab',
  color: 'var(--dsw-alias-label-tertiary, #999)',
  pointerEvents: 'none',
}

const indexBadgeStyle: React.CSSProperties = {
  width: 18,
  flexShrink: 0,
  textAlign: 'center',
  color: 'var(--dsw-alias-label-tertiary, #999)',
  fontSize: 11,
}

const channelTextStyle: React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const noteStyle: React.CSSProperties = { color: 'var(--dsw-alias-label-tertiary, #999)', fontSize: '12px' }

const unknownStyle: React.CSSProperties = { color: 'var(--dsw-alias-state-warn-primary, #f5a524)', fontSize: '11px' }

/** Health badge for one chain row, when the status snapshot knows the channel. */
function ChainHealth(props: {
  status: StatusView | null
  provider: string
  model: string
  t: Translate
}): React.JSX.Element | null {
  const { status, provider, model, t } = props
  const health = status?.channels.find((channel) => channel.channel === `${provider}::${model}`)
  if (health === undefined) return null
  const color = health.state === 'HEALTHY'
    ? 'var(--dsw-alias-state-success-primary, #30a46c)'
    : health.state === 'COOLDOWN'
      ? 'var(--dsw-alias-state-warn-primary, #f5a524)'
      : 'var(--dsw-alias-label-secondary, #888)'
  return (
    <span style={{ flexShrink: 0, fontSize: 11, color }}>
      {health.state === 'HEALTHY' ? t('healthy') : health.state === 'COOLDOWN' ? t('cooldown') : t('probe')}
      {' · '}{health.failures}
    </span>
  )
}

/** One ordered chain row: grip, channel, health, remove. Draggable like the
 *  shipped model rows — the whole row is the drag source. A row is also a
 *  drop target while any drag is in flight, which is what makes the drop
 *  indicator line actually reach the renderer. */
function ChainRow(props: {
  entry: ChainEntryView
  index: number
  inDirectory: boolean
  dragging: boolean
  hovered: boolean
  dropTarget: 'before' | 'after' | undefined
  draggable: boolean
  droppable: boolean
  t: Translate
  onRemove: (index: number) => void
  onHover: (index: number | null) => void
  onDragStart: (index: number) => void
  onDragEnd: () => void
  onDragOver: (index: number, half: 'before' | 'after') => void
  onDragLeave: (index: number) => void
  onDrop: (index: number, half: 'before' | 'after') => void
  status: StatusView | null
}): React.JSX.Element {
  const { entry, index, inDirectory, dragging, hovered, dropTarget, draggable, droppable, t, status } = props
  const preview = useRef<HTMLElement | null>(null)
  const key = `${entry.provider}::${entry.model}`

  const half = (event: React.DragEvent<HTMLDivElement>): 'before' | 'after' => {
    const rect = event.currentTarget.getBoundingClientRect()
    return event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
  }
  return (
    <div
      data-row-key={key}
      data-dragging={dragging || undefined}
      data-drop-target={dropTarget || undefined}
      draggable={draggable || undefined}
      onMouseEnter={() => props.onHover(index)}
      onMouseLeave={() => props.onHover(null)}
      onDragStart={draggable
        ? (event) => {
          event.dataTransfer.effectAllowed = 'move'
          event.dataTransfer.setData('application/x-dsh-daruma-chain', String(index))
          preview.current = startDragPreview(event, event.currentTarget)
          props.onDragStart(index)
        }
        : undefined}
      onDragEnd={() => {
        preview.current?.remove()
        preview.current = null
        props.onDragEnd()
      }}
      onDragOver={(event) => {
        if (!droppable) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        props.onDragOver(index, half(event))
      }}
      onDragLeave={() => props.onDragLeave(index)}
      onDrop={(event) => {
        if (!droppable) return
        event.preventDefault()
        props.onDrop(index, half(event))
      }}
      style={{
        ...rowStyle,
        ...(hovered && !dragging ? rowHoverStyle : {}),
        opacity: dragging ? 0.4 : 1,
        cursor: draggable ? 'grab' : 'default',
        // The drop indicator: a 2px brand-tinted line at the hovered edge,
        // the same accent the primary button fill carries.
        boxShadow: dropTarget === 'before'
          ? 'inset 0 2px 0 0 var(--dsw-alias-button-primary-fill, #3c8cff)'
          : dropTarget === 'after'
            ? 'inset 0 -2px 0 0 var(--dsw-alias-button-primary-fill, #3c8cff)'
            : undefined,
      }}
    >
      {draggable && (
        <span style={gripStyle} aria-hidden="true" title={t('chainDragHint')}>
          {IconDragDots ? <IconDragDots size={14} /> : <span style={{ letterSpacing: -2 }}>⋮⋮</span>}
        </span>
      )}
      <span style={indexBadgeStyle}>{index + 1}</span>
      <span style={channelTextStyle} title={`${entry.provider}/${entry.model}`}>
        {entry.provider}/{entry.model}
        {inDirectory === false && <span style={unknownStyle}> {t('chainUnknown')}</span>}
      </span>
      <ChainHealth status={status} provider={entry.provider} model={entry.model} t={t} />
      <Button
        size="sm"
        variant="ghost"
        onClick={() => props.onRemove(index)}
        title={t('chainRemove')}
        aria-label={t('chainRemove')}
      >
        {IconTrash ? <IconTrash size={14} /> : <span aria-hidden="true">ￗ</span>}
      </Button>
    </div>
  )
}

/**
 * The editor itself: the current chain (drag to reorder, remove) above, the
 * add-form (provider + model dropdowns over the discovered directory) below.
 */
export function ChainEditor(props: {
  api: DarumaApi
  t: Translate
  status: StatusView | null
}): React.JSX.Element {
  const { api, t, status } = props
  const [chain, setChain] = useState<ChainEntryView[]>([])
  const [directory, setDirectory] = useState<Record<string, CandidateView[]>>({})
  const [provider, setProvider] = useState('')
  const [model, setModel] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [savedAt, setSavedAt] = useState<number | null>(null)

  // Drag state, mirroring the shipped model-list editor: the dragged index
  // and the { row, half } drop target the hovered row reports.
  const [dragged, setDragged] = useState<number>()
  const [target, setTarget] = useState<{ index: number; half: 'before' | 'after' }>()
  const [hovered, setHovered] = useState<number | null>(null)

  const refreshChain = useCallback(async (): Promise<void> => {
    try {
      const value = await api.getChain()
      setChain(value.channels)
    } catch {
      // keep the last good chain; the editor stays quiet
    }
  }, [api])

  useEffect(() => {
    void refreshChain()
    void api.listProvidersModels().then(
      (value) => {
        setDirectory(value)
        if (provider === '' && Object.keys(value).length > 0) setProvider(Object.keys(value)[0] ?? '')
      },
      () => { /* directory unavailable: the add-form stays empty */ },
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api])

  // A chain write from anywhere (this editor, a second tab) refreshes the list.
  useEffect(() => api.subscribe(() => { void refreshChain() }), [api, refreshChain])

  const endDrag = (): void => {
    setDragged(undefined)
    setTarget(undefined)
    setHovered(null)
  }

  const move = (from: number, to: number): void => {
    if (from === to || from < 0 || from >= chain.length) return
    const next = [...chain]
    const [entry] = next.splice(from, 1)
    if (entry === undefined) return
    next.splice(to, 0, entry)
    setChain(next)
  }

  const providers = useMemo(() => {
    const names = new Set<string>(Object.keys(directory))
    for (const entry of chain) names.add(entry.provider)
    return [...names]
  }, [directory, chain])

  const chainKeys = useMemo(
    () => new Set(chain.map((entry) => `${entry.provider}::${entry.model}`)),
    [chain],
  )

  const providerOptions = useMemo<DropdownOption[]>(
    () => providers.map((name) => ({ value: name, label: name })),
    [providers],
  )

  const modelOptions = useMemo<DropdownOption[]>(() => {
    const candidates = directory[provider] ?? []
    return candidates.map((candidate) => ({
      value: candidate.model,
      label: (
        <span style={{ display: 'inline-flex', gap: 6, alignItems: 'baseline' }}>
          <span>{candidate.name}</span>
          <span style={{ color: 'var(--dsw-alias-label-tertiary, #999)' }}>{candidate.model}</span>
        </span>
      ),
      searchText: `${candidate.name} ${candidate.model}`,
    }))
  }, [directory, provider])

  const addEntry = (): void => {
    if (model === '') return
    if (chainKeys.has(`${provider}::${model}`)) {
      setModel('')
      return
    }
    setChain([...chain, { provider, model }])
    setModel('')
  }

  const removeAt = (index: number): void => {
    endDrag()
    setChain(chain.filter((_, position) => position !== index))
  }

  const save = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await api.setChain(chain)
      setSavedAt(Date.now())
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div style={sectionStyle}>
      <div style={noteStyle}>{t('chainManageHint')}</div>

      {chain.length === 0 && <div style={noteStyle}>{t('chainEmpty')}</div>}
      {chain.map((entry, index) => (
        <ChainRow
          key={`${entry.provider}::${entry.model}`}
          entry={entry}
          index={index}
          inDirectory={directory[entry.provider]?.some((candidate) => candidate.model === entry.model) ?? false}
          dragging={dragged === index}
          hovered={hovered === index}
          dropTarget={target?.index === index ? target.half : undefined}
          draggable={busy !== true && dragged === undefined}
          droppable={dragged !== undefined}
          t={t}
          onRemove={removeAt}
          onHover={setHovered}
          onDragStart={(index) => { setDragged(index) }}
          onDragEnd={endDrag}
          onDragOver={(index, half) => {
            setTarget((current) => current?.index === index && current.half === half ? current : { index, half })
          }}
          onDragLeave={(index) => {
            setTarget((current) => current?.index === index ? undefined : current)
          }}
          onDrop={(index, half) => {
            const insertion = index + (half === 'after' ? 1 : 0)
            if (dragged !== undefined) {
              move(dragged, insertion > dragged ? insertion - 1 : insertion)
            }
            endDrag()
          }}
          status={status}
        />
      ))}

      <div style={{ display: 'flex', gap: '8px' }}>
        <DarumaDropdown
          value={provider}
          options={providerOptions}
          onChange={(value) => { setProvider(value); setModel('') }}
          placeholder={t('providerPlaceholder')}
          t={t}
        />
        <DarumaDropdown
          value={model}
          options={modelOptions}
          onChange={setModel}
          placeholder={t('chainModelPlaceholder')}
          searchable
          disabled={provider === ''}
          t={t}
        />
        <Button size="sm" variant="outline" onClick={addEntry} disabled={model === '' || busy === true} title={t('chainAddHint')}>
          {IconPlus ? <IconPlus size={14} /> : <span aria-hidden="true">+</span>}
          {t('chainAdd')}
        </Button>
      </div>

      {error !== null && <div style={{ color: 'var(--dsw-alias-state-error-primary, #e5484d)' }}>{error}</div>}
      {savedAt !== null && <div style={noteStyle}>{t('chainSaved')}</div>}

      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <Button size="sm" variant="primary" onClick={() => void save()} disabled={busy || chain.length === 0}>
          {IconSave ? <IconSave size={14} /> : null}
          {busy ? t('loading') : t('chainSave')}
        </Button>
      </div>
    </div>
  )
}
