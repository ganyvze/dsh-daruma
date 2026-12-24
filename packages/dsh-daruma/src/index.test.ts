/**
 * Plugin-level regression for the DSH 0.3 model-selection contract.
 *
 * DSH 0.3 fixed each step's model at step preparation and rejects a request
 * proposing another route, so a mid-flight channel swap is no longer
 * expressible. Daruma records the switch durably at the failure boundary via
 * `agent.model.select()` and queues a continuation that the idle boundary
 * delivers through `agent.followup()`: the failing step ends, and the next
 * turn continues the task on the healthy channel without the human. These
 * tests drive the real plugin hooks to pin that behavior: the recorded
 * selection, the delivered continuation, the terminal action, and the audit
 * log.
 */

import { afterAll, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { ReasoningEffortId, type LlmCallConfig, type LlmResolvedModelInfo, type ResolvedRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { apply } from './index.ts'

const AGENT_ID = 'session-effort-1'

const BASE: LlmCallConfig = {
  provider: 'deepseek-official',
  model: 'deepseek-v4-flash',
  reasoningEffort: ReasoningEffortId('high'),
  maxTokens: 256_000,
}

type Listener = (payload: unknown, next: () => Promise<unknown>) => unknown

interface Harness {
  readonly ctx: Context
  readonly logs: string[]
  /** Drive one registered waterfall listener. */
  readonly fire: (event: string, payload: unknown, next?: () => Promise<unknown>) => Promise<unknown>
  readonly dir: string
}

/** Model metadata for one target; `efforts: undefined` means "no reasoning". */
function modelInfo(efforts: readonly string[] | undefined): LlmResolvedModelInfo {
  return {
    provider: 'mt',
    id: 'glm-5.2',
    name: 'GLM 5.2',
    ...(efforts === undefined
      ? {}
      : { reasoning: { efforts: efforts.map((id) => ({ id: ReasoningEffortId(id), name: id })) } }),
  } as LlmResolvedModelInfo
}

const dirs: string[] = []

function harness(options: {
  readonly efforts?: readonly string[] | undefined
  readonly throws?: boolean
  /** Override the budget of 3, so counted-failure paths can be exercised. */
  readonly failureBudget?: number
}): Harness {
  const logs: string[] = []
  const listeners = new Map<string, Listener>()
  const dir = mkdtempSync(join(tmpdir(), 'daruma-effort-'))
  dirs.push(dir)
  const scope = { get: () => ({}), update: async () => {}, watch: () => () => {} }
  const ctx = {
    logger: {
      info: (message: string) => { logs.push(`info: ${message}`) },
      warn: (message: string) => { logs.push(`warn: ${message}`) },
      error: (message: string) => { logs.push(`error: ${message}`) },
    },
    on: (event: string, listener: Listener) => {
      listeners.set(event, listener)
      return () => { listeners.delete(event) }
    },
    inject: () => ({}),
    get: (name: string) => (name === 'settings' ? { register: () => scope, mutate: async () => {} } : undefined),
    settings: { register: () => scope, mutate: async () => {} },
    llm: {
      resolveModelInfo: async () => {
        if (options.throws === true) throw new Error('NO_ADAPTER')
        return modelInfo(options.efforts)
      },
    },
  } as unknown as Context

  apply(ctx, {
    channels: [{ provider: 'mt', model: 'glm-5.2' }],
    failureBudget: options.failureBudget ?? 1,
    cooldownMs: 30_000,
    giveUpBudget: 8,
    stateFile: join(dir, 'channel-health.json'),
  })

  return {
    ctx,
    logs,
    dir,
    async fire(event, payload, next = async () => undefined) {
      const listener = listeners.get(event)
      if (listener === undefined) throw new Error(`no listener registered for ${event}`)
      return await listener(payload, next)
    },
  }
}

interface AgentStub extends Agent {
  model: { select: (selection: unknown) => void }
  followup: (message: unknown) => void
  session: { append: ReturnType<typeof vi.fn> }
}

function agentStub(): AgentStub {
  return {
    id: AGENT_ID,
    model: { select: vi.fn() },
    followup: vi.fn(),
    session: { append: vi.fn() },
  } as unknown as AgentStub
}

/** The step's selection, as `agent/pre-step` captures it. */
const SELECTION = { provider: BASE.provider, model: BASE.model, reasoningEffort: ReasoningEffortId('high') }

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

describe('dsh-daruma durable switch', () => {
  it('records the failover selection at the failure boundary and ends the step', async () => {
    const h = harness({ efforts: undefined })
    const agent = agentStub()
    await h.fire('agent/pre-step', { agent, modelSelection: SELECTION }, async () => undefined)
    await h.fire('agent/request', { agent }, async () => ({ ...BASE }))

    const action = await h.fire(
      'agent/request-error',
      {
        agent,
        failure: { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: 'too long' },
        turn: 26,
        step: 1,
        provider: BASE.provider,
      },
      async () => undefined,
    )

    // Terminal for this step: the step's model is fixed, so retrying the
    // tripped channel would burn the budget that motivated the switch.
    expect(action).toBeUndefined()
    expect(agent.model.select).toHaveBeenCalledWith({ provider: 'mt', model: 'glm-5.2' })
    expect(h.logs.some((line) => line.includes('continuation queued for the idle boundary'))).toBe(true)
  })

  it('carries an effort the failover target advertises', async () => {
    const h = harness({ efforts: ['off', 'low', 'high'] })
    const agent = agentStub()
    await h.fire('agent/pre-step', { agent, modelSelection: SELECTION }, async () => undefined)
    await h.fire('agent/request', { agent }, async () => ({ ...BASE }))
    await h.fire(
      'agent/request-error',
      { agent, failure: { code: 'QUOTA', status: 402, message: 'no quota' }, turn: 1, step: 1, provider: BASE.provider },
      async () => undefined,
    )

    expect(agent.model.select).toHaveBeenCalledWith({ provider: 'mt', model: 'glm-5.2', reasoningEffort: 'high' })
  })

  it('drops the effort when the target capability cannot be resolved', async () => {
    const h = harness({ throws: true })
    const agent = agentStub()
    await h.fire('agent/pre-step', { agent, modelSelection: SELECTION }, async () => undefined)
    await h.fire('agent/request', { agent }, async () => ({ ...BASE }))
    await h.fire(
      'agent/request-error',
      { agent, failure: { code: 'QUOTA', status: 402, message: 'no quota' }, turn: 1, step: 1, provider: BASE.provider },
      async () => undefined,
    )

    expect(agent.model.select).toHaveBeenCalledWith({ provider: 'mt', model: 'glm-5.2' })
  })

  it('records a target selection without an effort when none was requested', async () => {
    const h = harness({ efforts: undefined })
    const agent = agentStub()
    const noEffortSelection = { provider: BASE.provider, model: BASE.model }
    await h.fire('agent/pre-step', { agent, modelSelection: noEffortSelection }, async () => undefined)
    await h.fire('agent/request', { agent }, async () => ({ ...BASE }))
    await h.fire(
      'agent/request-error',
      { agent, failure: { code: 'QUOTA', status: 402, message: 'no quota' }, turn: 1, step: 1, provider: BASE.provider },
      async () => undefined,
    )

    expect(agent.model.select).toHaveBeenCalledWith({ provider: 'mt', model: 'glm-5.2' })
  })

  it('queues a continuation that the idle boundary delivers on the switched channel', async () => {
    const h = harness({ efforts: ['off', 'low', 'high'] })
    const agent = agentStub()
    await h.fire('agent/pre-step', { agent, modelSelection: SELECTION }, async () => undefined)
    await h.fire('agent/request', { agent }, async () => ({ ...BASE }))
    await h.fire(
      'agent/request-error',
      { agent, failure: { code: 'QUOTA', status: 402, message: 'no quota' }, turn: 1, step: 1, provider: BASE.provider },
      async () => undefined,
    )
    expect(agent.followup).not.toHaveBeenCalled()

    // The failing turn ends; the agent goes idle; the continuation starts
    // the next turn on the healthy channel.
    await h.fire('agent/status', { agent, status: 'idle' }, async () => undefined)

    expect(agent.followup).toHaveBeenCalledOnce()
    const text = (agent.followup.mock.calls[0]?.[0] as { content: { text: string }[] }).content[0]?.text ?? ''
    expect(text).toContain('daruma')
    expect(text).toContain('QUOTA')
    expect(text).toContain('mt/glm-5.2')
  })

  it('instructs a summary first when the failure was a context overflow', async () => {
    const h = harness({ efforts: undefined })
    const agent = agentStub()
    await h.fire('agent/pre-step', { agent, modelSelection: SELECTION }, async () => undefined)
    await h.fire('agent/request', { agent }, async () => ({ ...BASE }))
    await h.fire(
      'agent/request-error',
      {
        agent,
        failure: { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: 'too long' },
        turn: 1,
        step: 1,
        provider: BASE.provider,
      },
      async () => undefined,
    )
    await h.fire('agent/status', { agent, status: 'idle' }, async () => undefined)

    const text = (agent.followup.mock.calls[0]?.[0] as { content: { text: string }[] }).content[0]?.text ?? ''
    expect(text).toContain('summary')
  })

  it('writes the escalation into the JSONL audit log', async () => {
    const h = harness({ failureBudget: 3 })
    const agent = agentStub()
    await h.fire('agent/pre-step', { agent, modelSelection: SELECTION }, async () => undefined)
    await h.fire('agent/request', { agent }, async () => ({ ...BASE }))
    await h.fire(
      'agent/request-error',
      {
        agent,
        failure: { code: 'RATE_LIMIT', status: 429, message: 'slow down' },
        retryPolicy: {
          mode: 'normal',
          maxRetries: 5,
          retryableCodes: ['RATE_LIMIT'],
          initialDelayMs: 500,
          maxDelayMs: 10_000,
          jitterRatio: 0.1,
        },
        turn: 1,
        step: 1,
        provider: BASE.provider,
      },
      async () => undefined,
    )

    const lines = readFileSync(join(h.dir, 'failover-log.jsonl'), 'utf8').trim().split('\n')
    const failover = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((record) => record.kind === 'failover')
    expect(failover).toMatchObject({
      from: 'deepseek-official::deepseek-v4-flash',
      to: 'mt::glm-5.2',
      reason: 'RATE_LIMIT',
      retryExhausted: true,
      failoverCount: 1,
    })
  })
})

/**
 * The 2026-09-17 production failure these cover: one turn burned five
 * same-channel retries on `RATE_LIMIT` (10:49:30–10:49:42), the failure then
 * reached daruma exactly once, and `failureBudget: 3` kept the channel routable
 * — so a saturated channel never switched while a terminal code switched on its
 * first failure.
 */
describe('dsh-daruma retry-exhaustion escalation', () => {
  const SPENT: ResolvedRetryPolicy = {
    mode: 'normal',
    maxRetries: 5,
    retryableCodes: ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'],
    initialDelayMs: 500,
    maxDelayMs: 10_000,
    jitterRatio: 0.1,
  }
  const ALWAYS: ResolvedRetryPolicy = {
    mode: 'always',
    initialDelayMs: 500,
    maxDelayMs: 10_000,
    jitterRatio: 0.1,
  }

  /** One failed request, as the host hands it to the waterfall. */
  function failure(agent: Agent, retryPolicy?: ResolvedRetryPolicy): unknown {
    return {
      agent,
      failure: { code: 'RATE_LIMIT', status: 429, message: 'slow down' },
      turn: 1,
      step: 1,
      provider: BASE.provider,
      ...(retryPolicy === undefined ? {} : { retryPolicy }),
    }
  }

  it('fails over on the first failure once the retry budget is spent', async () => {
    const h = harness({ failureBudget: 3, efforts: ['off', 'low', 'high'] })
    const agent = agentStub()
    await h.fire('agent/pre-step', { agent, modelSelection: SELECTION }, async () => undefined)
    await h.fire('agent/request', { agent }, async () => ({ ...BASE }))

    const action = await h.fire('agent/request-error', failure(agent, SPENT), async () => undefined)
    expect(action).toBeUndefined()
    expect(agent.model.select).toHaveBeenCalledWith({ provider: 'mt', model: 'glm-5.2', reasoningEffort: 'high' })

    // A post-hoc auditor must be able to tell an escalated switch from a
    // counted one, so the decision carries the escalation into the JSONL log.
    const lines = readFileSync(join(h.dir, 'failover-log.jsonl'), 'utf8').trim().split('\n')
    const failover = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((record) => record.kind === 'failover')
    expect(failover).toMatchObject({
      from: 'deepseek-official::deepseek-v4-flash',
      to: 'mt::glm-5.2',
      reason: 'RATE_LIMIT',
      retryExhausted: true,
      failoverCount: 1,
    })
  })

  it('still needs three failing turns when no retry budget was spent', async () => {
    const h = harness({ failureBudget: 3, efforts: ['off', 'low', 'high'] })
    const agent = agentStub()
    await h.fire('agent/pre-step', { agent, modelSelection: SELECTION }, async () => undefined)
    await h.fire('agent/request', { agent }, async () => ({ ...BASE }))

    // No retryPolicy in the payload: nothing retried it, so it is one unit each.
    expect(await h.fire('agent/request-error', failure(agent), async () => undefined)).toBeUndefined()
    expect(await h.fire('agent/request-error', failure(agent), async () => undefined)).toBeUndefined()
    // Third failure trips the circuit: the switch is recorded durably.
    const third = await h.fire('agent/request-error', failure(agent), async () => undefined)
    expect(third).toBeUndefined()
    expect(agent.model.select).toHaveBeenCalledWith({ provider: 'mt', model: 'glm-5.2', reasoningEffort: 'high' })
  })

  it('does not read `always` mode as a spent budget', async () => {
    const h = harness({ failureBudget: 3, efforts: ['off', 'low', 'high'] })
    const agent = agentStub()
    await h.fire('agent/pre-step', { agent, modelSelection: SELECTION }, async () => undefined)
    await h.fire('agent/request', { agent }, async () => ({ ...BASE }))

    expect(await h.fire('agent/request-error', failure(agent, ALWAYS), async () => undefined)).toBeUndefined()
    expect(await h.fire('agent/request-error', failure(agent, ALWAYS), async () => undefined)).toBeUndefined()
    expect(await h.fire('agent/request-error', failure(agent, ALWAYS), async () => undefined)).toBeUndefined()
    expect(agent.model.select).toHaveBeenCalledWith({ provider: 'mt', model: 'glm-5.2', reasoningEffort: 'high' })
  })
})
