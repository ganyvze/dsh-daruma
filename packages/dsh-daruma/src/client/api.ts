/**
 * Client-side wire types and RPC wrapper for the `/dsh-daruma` channel.
 * Structural types only — no monorepo-internal imports.
 */

export type ChannelState = 'HEALTHY' | 'COOLDOWN' | 'PROBE'

export interface ChannelHealthView {
  channel: string
  state: ChannelState
  failures: number
  /** Epoch ms when the channel's cooldown ends; `0` when not cooling. */
  cooldownUntilMs: number
}

export interface StatusView {
  current: string | null
  backup: { provider: string; model: string } | null
  channels: ChannelHealthView[]
  failoverCount: number
  failoverHistory: Array<{ from: string; to: string; reason: string; at: number }>
  providers: string[]
}

export interface CandidateView {
  provider: string
  model: string
  /** Display name when the provider advertises one, else the model id. */
  name: string
}

/** One entry of the failover chain, as the UI and RPC exchange it. */
export interface ChainEntryView {
  provider: string
  model: string
}

export interface RpcResult<T = unknown> {
  ok: boolean
  value?: T
  error?: { code: string; message: string }
}

/** One unary call on the daruma channel. */
export type Rpc = (endpoint: string, payload?: unknown) => Promise<RpcResult>

export interface DarumaApi {
  status(): Promise<StatusView>
  listCandidates(provider: string): Promise<CandidateView[]>
  /** Every configured provider's models, keyed by provider (the chain editor's directory). */
  listProvidersModels(): Promise<Record<string, CandidateView[]>>
  setBackup(provider: string, model: string): Promise<void>
  clearBackup(): Promise<void>
  getChain(): Promise<{ channels: ChainEntryView[] }>
  setChain(channels: ChainEntryView[]): Promise<void>
  /**
   * Fires after a backup write has landed. The settings page and the composer
   * control are separate React trees over this one object, so a write in
   * either of them tells the other to reload. A failed write does not fire.
   * Returns the unsubscribe function.
   */
  subscribe(listener: () => void): () => void
}

export function createApi(rpc: Rpc): DarumaApi {
  const listeners = new Set<() => void>()
  const call = async <T>(endpoint: string, payload?: unknown): Promise<T> => {
    const result = (await rpc(endpoint, payload)) as RpcResult<T>
    if (!result.ok) {
      throw new Error(result.error?.message ?? `daruma rpc ${endpoint} failed`)
    }
    return result.value as T
  }
  // The write has already landed by the time this runs. One view that throws
  // while refreshing must not hide the change from the others, nor fail the
  // call the user just made.
  const notify = (): void => {
    for (const listener of listeners) {
      try {
        listener()
      } catch {
        // see above
      }
    }
  }

  return {
    status: () => call<StatusView>('status'),
    listCandidates: (provider) => call<CandidateView[]>('listCandidates', { provider }),
    listProvidersModels: () => call<Record<string, CandidateView[]>>('listProvidersModels'),
    setBackup: async (provider, model) => {
      await call<{ ok: boolean }>('setBackup', { provider, model })
      notify()
    },
    clearBackup: async () => {
      await call<{ ok: boolean }>('clearBackup')
      notify()
    },
    getChain: () => call<{ channels: ChainEntryView[] }>('getChain'),
    setChain: async (channels) => {
      await call<{ ok: boolean }>('setChain', { channels })
      notify()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
