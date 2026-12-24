/**
 * dsh-daruma — Daruma resilience plugin for DeepSeek Harness.
 *
 * Mounts the recovery engine on the agent loop's model-request extension
 * points:
 *
 * - `agent/request-error`: observe failures; when a channel trips, pick the
 *   failover target, switch the session's durable model selection via
 *   `agent.model.select()`, and queue an automatic continuation so the NEXT
 *   turn continues the interrupted task on the healthy channel without the
 *   human intervening.
 * - `agent/request`: clears per-attempt failure attribution only (the hook is
 *   deprecated for config changes; DSH 0.3 fixed each step's model at step
 *   preparation and rejects a request that proposes another route).
 *
 * DSH 0.3 model-selection contract: a step's provider/model is captured when
 * the step is proposed and cannot change for that step's retries, so the
 * failing step itself cannot move to another channel. Daruma therefore ends
 * that step, records the switch durably, and — when the agent goes idle —
 * delivers a continuation message through `agent.followup()`: a new turn
 * starts on the healthy channel, with the full conversation history intact,
 * and the continuation text tells the model to pick the work back up (and to
 * summarize first when the failure was a context overflow). The user sees a
 * brief interruption and then the task carrying on by itself.
 *
 * It is intentionally downstream of the in-box `dsh-llm-retry`: that plugin
 * owns same-channel retry and delegates here (via `next()`) when it gives up,
 * so daruma only escalates after retry has exhausted its budget.
 *
 * That position is also read as evidence: a failure retry already spent its
 * budget on arrives as `retryExhausted` and opens the circuit on the first one,
 * instead of waiting for `failureBudget` failing turns (see `isRetryExhausted`).
 *
 * Additionally mounts the `/dsh-daruma` RPC channel (status, candidate
 * discovery, backup selection) for the web client UI. Recovery decisions are
 * recorded only in the JSONL audit log: appending `daruma/*` session events
 * leaves an unmarked type the host does not know, and current harnesses then
 * refuse to load the whole session.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { RequestErrorAction } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import {
  channelIdOf,
  isRetryExhausted,
  toFailureSignal,
} from './mapping.ts'
import { resolveConfig, type PluginConfig } from './config.ts'
import { RecoveryEngine } from './engine.ts'
import { JsonFileChannelHealthStore } from './store.ts'
import { JsonlFailoverLogStore } from './failover-log.ts'
import type { DarumaFailoverEvent, DarumaGiveUpEvent } from './failover-events.ts'
import { mountStatus } from './status.ts'
import { FileChainStore, toChannels } from './chain.ts'
import { mountRpc } from './rpc.ts'
import { modelId, type Channel, type ChannelId } from 'daruma-core'
import type { LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import { mountWithWebTransport } from './host-mount.ts'

export const name = 'dsh-daruma'
export const inject = ['agents', 'settings', 'llm'] as const

/**
 * The agent surface daruma switches: DSH 0.3's `Agent.model` (durable model
 * selection) and `Agent.followup` (queue + wake a continuation turn). The
 * workspace's type copy predates both, so the surface is structural — the
 * running host supplies the real one.
 */
interface SwitchableAgent {
  readonly id: string
  model: { select(selection: { provider: string; model: string; reasoningEffort?: string }): void }
  followup(message: UserMessage): void
}

/** The pre-step payload's step-captured selection (DSH 0.3; older payloads omit it). */
interface PreStepPayload {
  agent: SwitchableAgent
  modelSelection?: { provider: string; model: string; reasoningEffort?: string }
}

export type { DarumaFailoverEvent, DarumaGiveUpEvent }

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    'daruma/failover': DarumaFailoverEvent
    'daruma/give-up': DarumaGiveUpEvent
  }
}

export function apply(ctx: Context, rawConfig: PluginConfig = {}): void {
  const config = resolveConfig(rawConfig)
  const store = new JsonFileChannelHealthStore(config.stateFile)
  const chain = new FileChainStore(config.chainFile, config.channels)
  // The chain file is the source of truth once it exists; cordis.patch.yml
  // seeds it on first boot, and the settings UI edits it from then on.
  const seededChannels = toChannels(chain.get())
  const engine = new RecoveryEngine({ ...config, channels: seededChannels }, store)
  const failoverLog = new JsonlFailoverLogStore(config.logFile)
  const status = mountStatus(ctx.get('settings'), config.backupFile)
  ctx.logger.info(`dsh-daruma: backup channel stored via ${status.storageKind}`)

  /**
   * Push the chain file's current content into the engine. Called after every
   * chain write (the settings UI) so an edit applies to the next decision
   * without a restart; a failed read keeps the last known chain.
   */
  const reloadChain = (): void => {
    try {
      engine.setChannels(toChannels(chain.get()))
    } catch (error) {
      ctx.logger.warn(`dsh-daruma: chain reload failed: ${String(error)}`)
    }
  }

  // Boot record: one line per plugin start, so audits can align restart
  // boundaries with the failover/give-up lines that follow.
  failoverLog.append({
    kind: 'boot',
    t: Date.now(),
    pid: process.pid,
    channels: seededChannels.map((channel) => channel.id),
    failureBudget: config.failureBudget,
    cooldownMs: config.cooldownMs,
    giveUpBudget: config.giveUpBudget,
  })

  // Per-agent channel currently in use (tracked from the step selection).
  const currentChannel = new Map<string, ChannelId>()
  // Per-agent selection of the step in flight, for the failover's effort.
  const lastSelection = new Map<string, { provider: string; model: string; reasoningEffort?: string }>()
  // Continuation messages queued at a failover, delivered when the agent goes
  // idle (the failing turn has ended; the continuation starts the next one).
  const continuations = new Map<string, UserMessage>()
  // Agents whose latest request-attempt failed and has not been followed by a
  // fresh request yet. `agent/pre-step` infers "the last request succeeded"
  // only when the agent is absent here (see onSuccess wiring below).
  const failedSinceRequest = new Set<string>()

  /**
   * The continuation message a failover queues: it names what failed, which
   * channel took over, and tells the model to pick the work back up on the
   * new route with the conversation history intact — summarizing first when
   * the failure was a context overflow, which would fail again otherwise.
   */
  function continuationMessage(channel: ChannelId, target: Channel, reason: string): UserMessage {
    const overflow = reason === 'CONTEXT_WINDOW_EXCEEDED'
    return createUserMessage({
      content: [{
        type: 'text',
        text:
          `[daruma] The previous model request on ${channel} failed (${reason}) and the session has switched to ${target.provider}/${target.model}. `
          + 'Continue the task directly on the new model — the conversation context above is intact and the work already done still counts. '
          + (overflow
            ? 'The failure was a context overflow: first write a brief summary of the work completed so far, then continue from it.'
            : 'Do not restart or re-plan the task; resume it where it left off.'),
      }],
      source: { kind: 'user' },
    })
  }

  /** The user-chosen backup channel, if set and healthy. */
  const backupChannel = (): Channel | undefined => {
    const backup = status.getBackup()
    if (backup === undefined) return undefined
    return { id: channelIdOf(backup.provider, backup.model), provider: backup.provider, model: modelId(backup.model) }
  }

  /**
   * The selection to switch to: the target route, carrying the caller's
   * reasoning effort only when the target advertises it. An effort the target
   * cannot take is dropped (the target then applies its own default) —
   * carrying it would fail the loop's capability validation before dispatch.
   * @param agentId - the agent whose effort to carry.
   * @param target - the recovery-chosen channel.
   */
  const targetSelection = async (
    agentId: string,
    target: Channel,
  ): Promise<{ provider: string; model: string; reasoningEffort?: string }> => {
    const requested = lastSelection.get(agentId)?.reasoningEffort
    if (requested === undefined) return { provider: target.provider, model: target.model }
    try {
      const info: LlmResolvedModelInfo = await ctx.llm.resolveModelInfo(target.provider, target.model)
      const accepted = (info.reasoning?.efforts ?? []).map((effort) => effort.id) as readonly string[]
      return accepted.includes(requested)
        ? { provider: target.provider, model: target.model, reasoningEffort: requested }
        : { provider: target.provider, model: target.model }
    } catch {
      return { provider: target.provider, model: target.model }
    }
  }

  // The hook is deprecated for config changes (DSH 0.3 fixed each step's
  // model at step preparation and rejects a request proposing another route),
  // but it is still the per-attempt boundary: a fresh attempt supersedes any
  // recorded failure attribution. It touches nothing else.
  ctx.on('agent/request', async (payload, next) => {
    failedSinceRequest.delete(payload.agent.id)
    return next()
  })

  ctx.on('agent/request-error', async (payload, next): Promise<RequestErrorAction> => {
    failedSinceRequest.add(payload.agent.id)
    const channel = currentChannel.get(payload.agent.id) ?? channelIdOf(payload.provider, '')
    // Reaching this listener already means the in-box retry declined the code;
    // for a code its own policy calls retryable, that is a spent budget rather
    // than a single attempt.
    const signal = toFailureSignal(
      payload.failure,
      channel,
      Date.now(),
      isRetryExhausted(payload.failure.code, payload.retryPolicy),
    )
    const plan = engine.onFailure(signal, backupChannel(), payload.agent.id)

    if (plan.verdict.kind === 'FAILOVER') {
      const target = plan.verdict.target
      failoverLog.append({
        kind: 'failover',
        t: Date.now(),
        agentId: payload.agent.id,
        from: channel,
        to: target.id,
        reason: signal.code,
        status: payload.failure.status,
        // Audit trail for *why now*: an escalated switch is not a counted one.
        ...(signal.retryExhausted === true ? { retryExhausted: true } : {}),
        turn: payload.turn,
        step: payload.step,
        failoverCount: plan.failoverCount,
        giveUpBudget: engine.giveUpBudget,
      })
      // DSH 0.3: the step's model is fixed, so the switch is recorded
      // durably and takes effect on the next turn. The current step ends
      // here (no retry on the tripped channel); the agent survives, and
      // the queued continuation restarts the task on the healthy channel
      // as soon as the agent goes idle — no human intervention.
      try {
        const selection = await targetSelection(payload.agent.id, target)
        ;(payload.agent as unknown as SwitchableAgent).model.select(selection)
        currentChannel.set(payload.agent.id, target.id)
        continuations.set(payload.agent.id, continuationMessage(channel, target, signal.code))
        ctx.logger.warn(
          `dsh-daruma: failover ${channel} -> ${target.id} (${signal.code}) agent=${payload.agent.id} turn=${payload.turn} step=${payload.step}; continuation queued for the idle boundary`,
        )
      } catch (error) {
        ctx.logger.warn(
          `dsh-daruma: failover ${channel} -> ${target.id} recorded but the selection switch failed: ${String(error)}`,
        )
      }
      // Terminal for this step: retrying the tripped channel would burn the
      // budget that motivated the switch.
      return undefined
    }

    if (plan.verdict.kind === 'GIVE_UP') {
      const reason = plan.verdict.reason === 'no-routable-fallback' ? 'no-routable-fallback' : 'give-up-budget-exhausted'
      failoverLog.append({
        kind: 'give-up',
        t: Date.now(),
        agentId: payload.agent.id,
        from: channel,
        reason,
        status: payload.failure.status,
        turn: payload.turn,
        step: payload.step,
        failoverCount: plan.failoverCount,
        giveUpBudget: engine.giveUpBudget,
      })
      ctx.logger.error(`dsh-daruma: giving up (${plan.verdict.reason})`)
    }

    // RETRY_NOW / GIVE_UP: delegate downstream (retry may still own it).
    return next()
  })

  // The host exposes no request-success event. Two adjacent host events prove
  // "the previous model request completed without erroring":
  //   1. `agent/pre-step` — the loop proposes the next step;
  //   2. `agent/turn-stopping` — the turn is about to close.
  // At either point, `currentChannel` still names the channel of the last
  // request, so it earns a success record — unless a failure is still
  // un-attributed (`failedSinceRequest`), which gates the false-positive
  // where the turn died on an error and never sent another request.
  // The turn-stopping arm is what makes single-step tasks (headless one-shot
  // prompts) reset health: their only pre-step fires before any request.
  // Never blocks the host loop: errors are logged and swallowed; the
  // pre-step waterfall always calls through.
  const recordInferredSuccess = (agentId: string): void => {
    const channel = currentChannel.get(agentId)
    if (channel !== undefined && !failedSinceRequest.has(agentId)) {
      engine.onSuccess(channel)
    }
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    try {
      const step = payload as unknown as PreStepPayload
      recordInferredSuccess(step.agent.id)
      // The step's selection is fixed here; remember it so a failover can
      // carry the caller's reasoning effort onto the target route.
      const selection = step.modelSelection
      if (selection !== undefined) {
        lastSelection.set(step.agent.id, {
          provider: selection.provider,
          model: selection.model,
          ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
        })
        currentChannel.set(step.agent.id, channelIdOf(selection.provider, selection.model))
      }
    } catch (error) {
      ctx.logger.warn(`dsh-daruma: success recording failed: ${String(error)}`)
    }
    return next()
  })

  ctx.on('agent/turn-stopping', ({ agent }) => {
    try {
      recordInferredSuccess(agent.id)
    } catch (error) {
      ctx.logger.warn(`dsh-daruma: success recording failed: ${String(error)}`)
    }
  })

  // The failing turn ends when the request-error listener declines the retry;
  // the agent then transitions to idle. At that boundary the queued
  // continuation starts the next turn on the healthy channel — the task
  // carries on without the human. Never blocks: a delivery failure is
  // logged and the queue entry dropped.
  ctx.on('agent/status', (payload) => {
    const agent = (payload as unknown as { agent?: SwitchableAgent } | undefined)?.agent
    if (agent === undefined) return
    const continuation = continuations.get(agent.id)
    if (continuation === undefined) return
    continuations.delete(agent.id)
    try {
      agent.followup(continuation)
      ctx.logger.info(
        `dsh-daruma: continuation delivered to ${agent.id} — the next turn continues on the switched channel`,
      )
    } catch (error) {
      ctx.logger.warn(`dsh-daruma: continuation delivery failed: ${String(error)}`)
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    currentChannel.delete(agent.id)
    lastSelection.delete(agent.id)
    continuations.delete(agent.id)
    failedSinceRequest.delete(agent.id)
    engine.clearScope(agent.id)
  })

  // The web transport arrives when the host provides it — on some host
  // generations only after an async setup step — so the RPC channel mounts
  // from an injection callback instead of a synchronous service read.
  mountWithWebTransport(ctx, (transportCtx) => {
    mountRpc(transportCtx, {
      engine,
      currentChannel,
      status,
      chain,
      reloadChain,
      getLlm: () => ctx.llm,
      getSettings: () => ctx.get('settings'),
    })
  })
}
