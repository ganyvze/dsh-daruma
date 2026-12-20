/**
 * ChainEditor: the failover-chain editor for the settings page.
 *
 * Lists every model the host can discover (the adapter registry first, then
 * the `llm-pi-ai` settings section — the same sources the backup picker
 * uses), lets the user build the ordered chain — primary first, fallbacks
 * after — and saves it through the `/dsh-daruma` channel. The saved chain
 * lives in `chain.json` and is pushed into the recovery engine without a
 * restart, so an edit applies to the next failover decision.
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { CandidateView, ChainEntryView, DarumaApi, StatusView } from './api.ts'

type Translate = (key: string) => string

const sectionStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '8px',
  padding: '12px 0',
  fontSize: '13px',
}

const rowStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '8px',
}

const noteStyle: React.CSSProperties = { color: 'var(--dsw-text-tertiary, #999)', fontSize: '12px' }

const selectStyle: React.CSSProperties = {
  flex: 1,
  padding: '4px 8px',
  fontSize: 13,
  minWidth: 0,
}

const ellipsisStyle: React.CSSProperties = {
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

/** Health badge for one chain row, when the status snapshot knows the channel. */
function ChainHealthPill(props: {
  status: StatusView | null
  provider: string
  model: string
  t: Translate
}): React.JSX.Element | null {
  const { status, provider, model, t } = props
  const health = status?.channels.find((channel) => channel.channel === `${provider}::${model}`)
  if (health === undefined) return null
  const label = health.state === 'HEALTHY' ? t('healthy') : health.state === 'COOLDOWN' ? t('cooldown') : t('probe')
  return (
    <span style={{ flexShrink: 0, fontSize: 11, color: 'var(--dsw-text-tertiary, #999)' }}>
      {label} · {health.failures}
    </span>
  )
}

/** One ordered chain row: drag-order buttons, the channel, its health, remove. */
function ChainRow(props: {
  entry: ChainEntryView
  index: number
  total: number
  inDirectory: boolean
  t: Translate
  onMove: (index: number, delta: number) => void
  onRemove: (index: number) => void
  status: StatusView | null
}): React.JSX.Element {
  const { entry, index, total, inDirectory, t, onMove, onRemove, status } = props
  return (
    <div style={{ ...rowStyle, padding: '4px 0' }}>
      <span style={{ width: 18, flexShrink: 0, color: 'var(--dsw-text-tertiary, #999)', fontSize: 11 }}>
        {index + 1}
      </span>
      <Button size="sm" variant="ghost" disabled={index === 0} onClick={() => onMove(index, -1)} title={t('moveUp')}>
        ▲
      </Button>
      <Button size="sm" variant="ghost" disabled={index === total - 1} onClick={() => onMove(index, 1)} title={t('moveDown')}>
        ▼
      </Button>
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={ellipsisStyle}>
          {entry.provider}/{entry.model}
        </span>
        {inDirectory === false && <span style={noteStyle}> {t('chainUnknown')}</span>}
      </span>
      <ChainHealthPill status={status} provider={entry.provider} model={entry.model} t={t} />
      <Button size="sm" variant="ghost" onClick={() => onRemove(index)}>{t('chainRemove')}</Button>
    </div>
  )
}

/**
 * The editor itself: current chain (editable, reorderable, removable) above,
 * add-form (provider + model picker over the discovered directory) below.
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
  const [modelSearch, setModelSearch] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [savedAt, setSavedAt] = useState<number | null>(null)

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

  // Providers the add-form can offer: the discovered directory plus anything
  // the current chain references (a provider may serve models the directory
  // could not list).
  const providers = useMemo(() => {
    const names = new Set<string>(Object.keys(directory))
    for (const entry of chain) names.add(entry.provider)
    return [...names]
  }, [directory, chain])

  const models = useMemo(() => {
    const candidates = directory[provider] ?? []
    const needle = modelSearch.trim().toLowerCase()
    if (needle === '') return candidates
    return candidates.filter((candidate) =>
      candidate.model.toLowerCase().includes(needle) || candidate.name.toLowerCase().includes(needle))
  }, [directory, provider, modelSearch])

  const chainKeys = useMemo(
    () => new Set(chain.map((entry) => `${entry.provider}::${entry.model}`)),
    [chain],
  )

  const addEntry = (): void => {
    const candidate = models.find((model) => model.provider === provider)
    if (candidate === undefined) return
    if (chainKeys.has(`${candidate.provider}::${candidate.model}`)) return
    setChain([...chain, { provider: candidate.provider, model: candidate.model }])
    setModelSearch('')
  }

  const removeAt = (index: number): void => {
    setChain(chain.filter((_, position) => position !== index))
  }

  const move = (index: number, delta: number): void => {
    const target = index + delta
    if (target < 0 || target >= chain.length) return
    const next = [...chain]
    const [entry] = next.splice(index, 1)
    if (entry === undefined) return
    next.splice(target, 0, entry)
    setChain(next)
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
          total={chain.length}
          inDirectory={directory[entry.provider]?.some((candidate) => candidate.model === entry.model) ?? false}
          t={t}
          onMove={move}
          onRemove={removeAt}
          status={status}
        />
      ))}

      <div style={{ display: 'flex', gap: '8px' }}>
        <select
          value={provider}
          onChange={(event) => { setProvider(event.currentTarget.value); setModelSearch('') }}
          style={selectStyle}
        >
          {providers.length === 0 && <option value="">{t('providerPlaceholder')}</option>}
          {providers.map((name) => (
            <option key={name} value={name}>{name}</option>
          ))}
        </select>
        <select
          value={modelSearch === '' && models.length > 0 ? (models[0]?.model ?? '') : modelSearch}
          onChange={(event) => setModelSearch(event.currentTarget.value)}
          style={selectStyle}
        >
          {models.length === 0 && <option value="">{t('chainModelPlaceholder')}</option>}
          {models.map((candidate) => (
            <option key={candidate.model} value={candidate.model}>
              {candidate.name}{chainKeys.has(`${candidate.provider}::${candidate.model}`) ? ` · ${t('chainInChain')}` : ''}
            </option>
          ))}
        </select>
        <Button size="sm" variant="outline" onClick={addEntry} disabled={models.length === 0}>
          {t('chainAdd')}
        </Button>
      </div>

      <div style={{ display: 'flex', gap: '8px' }}>
        <input
          value={modelSearch}
          placeholder={t('chainSearchPlaceholder')}
          onChange={(event) => setModelSearch(event.currentTarget.value)}
          style={{ ...selectStyle, flex: 2 }}
        />
      </div>

      {error !== null && <div style={{ color: 'var(--dsw-text-danger, #e5484d)' }}>{error}</div>}
      {savedAt !== null && <div style={noteStyle}>{t('chainSaved')}</div>}

      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <Button size="sm" variant="primary" onClick={() => void save()} disabled={busy || chain.length === 0}>
          {busy ? t('loading') : t('chainSave')}
        </Button>
      </div>
    </div>
  )
}
