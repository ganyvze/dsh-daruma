import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { mountRpc, type RpcDeps } from './rpc.ts'

interface Harness {
  readonly ctx: Context
  readonly warns: string[]
  readonly effects: string[]
}

function harness(connection: unknown): Harness {
  const warns: string[] = []
  const effects: string[] = []
  const ctx = {
    get: (name: string) => (name === 'connection' ? connection : undefined),
    effect: (callback: () => unknown, label?: string) => {
      effects.push(label ?? '(unlabeled)')
      callback()
    },
    logger: {
      warn: (message: string) => { warns.push(message) },
      info: () => {},
    },
  } as unknown as Context
  return { ctx, warns, effects }
}

interface ChainStoreLike {
  get(): { provider: string; model: string }[]
  set(channels: readonly { provider: string; model: string }[]): Promise<void>
}

function deps(overrides: Partial<RpcDeps> = {}): RpcDeps {
  return {
    engine: {
      channels: [],
      listHealth: () => [],
      failoverCount: 0,
      history: [],
      giveUpBudget: 8,
    },
    currentChannel: new Map(),
    status: {
      getBackup: () => undefined,
      setBackup: async () => {},
      clearBackup: async () => {},
    },
    chain: {
      get: () => [],
      set: async () => {},
    } as unknown as ChainStoreLike,
    reloadChain: () => {},
    getLlm: () => undefined,
    getSettings: () => undefined,
    ...overrides,
  } as unknown as RpcDeps
}

describe('mountRpc', () => {
  it('registers the /dsh-daruma channel and ties its disposer to an effect', () => {
    const channels: string[] = []
    const connection = {
      rpc: {
        handle: (channel: string) => {
          channels.push(channel)
          return async () => {}
        },
      },
    }
    const { ctx, warns, effects } = harness(connection)

    mountRpc(ctx, deps())

    expect(channels).toEqual(['/dsh-daruma'])
    expect(effects).toEqual(['dsh-daruma: /dsh-daruma rpc channel'])
    expect(warns).toEqual([])
  })

  it('warns instead of throwing when the host refuses the channel registration', () => {
    const connection = {
      rpc: {
        handle: () => {
          throw new Error('cannot get property "webServer" without inject')
        },
      },
    }
    const { ctx, warns, effects } = harness(connection)

    expect(() => mountRpc(ctx, deps())).not.toThrow()
    expect(effects).toEqual([])
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain('could not be registered')
    expect(warns[0]).toContain('without inject')
  })

  it('does nothing when the host composes no web transport', () => {
    const { ctx, warns, effects } = harness(undefined)
    mountRpc(ctx, deps())
    expect(effects).toEqual([])
    expect(warns).toEqual([])
  })
})

/** Mount one channel whose handle captures the dispatch closure. */
function mountCapturing(connection: Record<string, unknown>, overrides: Partial<RpcDeps> = {}): {
  call: (endpoint: string, payload?: unknown) => Promise<unknown>
} {
  let captured: ((endpoint: string, payload?: unknown, signal?: AbortSignal) => Promise<unknown>) | undefined
  connection.rpc = {
    handle: (_channel: string, handler: (endpoint: string, payload: unknown, signal: AbortSignal) => Promise<unknown>) => {
      captured = handler
      return async () => {}
    },
  }
  mountRpc(harness(connection).ctx, deps(overrides))
  if (captured === undefined) throw new Error('dispatch was not captured')
  return { call: (endpoint, payload) => captured!(endpoint, payload, new AbortController().signal) }
}

describe('chain endpoints', () => {
  it('getChain returns the stored chain', async () => {
    const chain: { provider: string; model: string }[] = [
      { provider: 'mt', model: 'glm-5.2' },
      { provider: 'mt', model: 'deepseek-v4-flash' },
    ]
    const { call } = mountCapturing({}, {
      chain: { get: () => chain, set: async () => {} } as unknown as ChainStoreLike,
    })
    const result = (await call('getChain')) as { ok: boolean; value: { channels: unknown[] } }
    expect(result.ok).toBe(true)
    expect(result.value.channels).toEqual(chain)
  })

  it('setChain validates, persists, and reloads the engine chain', async () => {
    const set = vi.fn(async () => {})
    const reloadChain = vi.fn()
    const { call } = mountCapturing({}, {
      chain: { get: () => [], set } as unknown as ChainStoreLike,
      reloadChain,
    })
    const ok = (await call('setChain', {
      channels: [{ provider: 'mt', model: 'glm-5.2' }],
    })) as { ok: boolean }
    expect(ok.ok).toBe(true)
    expect(set).toHaveBeenCalledWith([{ provider: 'mt', model: 'glm-5.2' }])
    expect(reloadChain).toHaveBeenCalledOnce()

    const bad = (await call('setChain', { channels: [{ provider: '', model: 'x' }] })) as {
      ok: boolean
      error: { code: string }
    }
    expect(bad.ok).toBe(false)
    expect(bad.error.code).toBe('bad-request')
  })
})

describe('listProvidersModels', () => {
  it('reports every provider the settings section declares', async () => {
    const llm = {
      listProviders: () => [{ id: 'mt' }],
      listModels: async () => { throw new Error('no adapter directory') },
    }
    const { call } = mountCapturing({}, {
      getLlm: () => llm as never,
      getSettings: () => ({
        describe: () => [{ ns: 'llm-pi-ai', value: { providers: { mt: { models: [{ id: 'glm-5.2' }, { id: 'x' }] } } } }],
      }),
    })
    const result = (await call('listProvidersModels')) as { ok: boolean; value: Record<string, unknown[]> }
    expect(result.ok).toBe(true)
    expect(result.value.mt).toEqual([
      { provider: 'mt', model: 'glm-5.2', name: 'glm-5.2' },
      { provider: 'mt', model: 'x', name: 'x' },
    ])
  })

  it('omits providers with no discoverable models', async () => {
    const { call } = mountCapturing({}, {
      getLlm: () => ({
        listProviders: () => [{ id: 'dead' }],
        listModels: async () => [],
      }) as never,
      getSettings: () => undefined,
    })
    const result = (await call('listProvidersModels')) as { ok: boolean; value: Record<string, unknown[]> }
    expect(result.ok).toBe(true)
    expect(result.value).toEqual({})
  })
})
