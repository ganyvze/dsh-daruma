/**
 * Plugin config parsing: cordis.patch.yml `config` → daruma-core config.
 */

import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { modelId, type Channel, type RecoveryPolicyConfig } from 'daruma-core'
import { channelIdOf } from './mapping.ts'

export interface ChannelEntry {
  readonly provider: string
  readonly model: string
}

export interface PluginConfig {
  /** Ordered failover chain. `null` (a YAML key with only commented entries) reads as empty. */
  readonly channels?: readonly ChannelEntry[] | null
  readonly failureBudget?: number
  readonly cooldownMs?: number
  readonly giveUpBudget?: number
  readonly tripOnRetryExhausted?: boolean
  readonly stateFile?: string
  readonly logFile?: string
  /** Backup-channel file, used on hosts without namespaced settings (DSH 0.2+). */
  readonly backupFile?: string
  /** Failover-chain file; defaults to `chain.json` next to the state file. */
  readonly chainFile?: string
}

export interface ResolvedConfig extends RecoveryPolicyConfig {
  readonly stateFile: string
  readonly logFile: string
  readonly backupFile: string
  readonly chainFile: string
}

/**
 * Resolve the harness home the way the host does (`dsh-home-paths`): an
 * explicit `stateFile` wins, then `$DSH_HOME`, then `~/.dsh`. Honoring
 * `DSH_HOME` keeps test and sandbox profiles isolated on every platform
 * instead of writing into the user's real `~/.dsh`.
 *
 * @param env - environment mapping to read `$DSH_HOME` from.
 * @returns the absolute default state-file path.
 */
export function defaultStateFile(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DSH_HOME?.trim()
  const home = configured !== undefined && configured !== '' ? configured : join(homedir(), '.dsh')
  return join(home, 'daruma', 'channel-health.json')
}

export function defaultLogFile(stateFile: string): string {
  return join(dirname(stateFile), 'failover-log.jsonl')
}

export function defaultBackupFile(stateFile: string): string {
  return join(dirname(stateFile), 'backup-channel.json')
}

export function defaultChainFile(stateFile: string): string {
  return join(dirname(stateFile), 'chain.json')
}

/**
 * Validate one raw failover chain (cordis.patch.yml entries or a chain-file
 * payload): an array of non-empty, bounded, unique provider/model pairs.
 * @param value - the raw chain, whatever produced it.
 * @returns the validated entries in order.
 */
export function parseChannelEntries(value: unknown): ChannelEntry[] {
  if (!Array.isArray(value)) throw new Error('invalid chain: expected an array')
  const entries: ChannelEntry[] = []
  const seen = new Set<string>()
  value.forEach((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`invalid chain at index ${index}: expected an object`)
    }
    const { provider, model } = entry as Record<string, unknown>
    if (typeof provider !== 'string' || provider.trim() === '' || typeof model !== 'string' || model.trim() === '') {
      throw new Error(`invalid chain at index ${index}: provider/model must be non-empty strings`)
    }
    if (provider.length > 256 || model.length > 256) {
      throw new Error(`invalid chain at index ${index}: provider/model too long`)
    }
    const id = channelIdOf(provider, model)
    if (seen.has(id)) throw new Error(`invalid chain: duplicate provider/model pair`)
    seen.add(id)
    entries.push({ provider, model })
  })
  return entries
}

export function resolveConfig(raw: PluginConfig = {}): ResolvedConfig {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid config: expected an object')
  // `channels:` with only commented entries parses as null in YAML; that reads
  // as an empty chain rather than a config error, so a bundle patch that ships
  // the key commented out still activates (the profile may seed a chain file).
  const channels: Channel[] = parseChannelEntries(raw.channels ?? []).map((entry) => ({
    id: channelIdOf(entry.provider, entry.model),
    provider: entry.provider,
    model: modelId(entry.model),
  }))

  const positiveInteger = (value: number | undefined, fallback: number, name: string): number => {
    const resolved = value ?? fallback
    if (!Number.isSafeInteger(resolved) || resolved <= 0) {
      throw new Error(`invalid ${name}: expected a positive integer`)
    }
    return resolved
  }
  const failureBudget = positiveInteger(raw.failureBudget, 3, 'failureBudget')
  const cooldownMs = positiveInteger(raw.cooldownMs, 30_000, 'cooldownMs')
  const giveUpBudget = positiveInteger(raw.giveUpBudget, 8, 'giveUpBudget')
  if (raw.tripOnRetryExhausted !== undefined && typeof raw.tripOnRetryExhausted !== 'boolean') {
    throw new Error('invalid tripOnRetryExhausted: expected a boolean')
  }
  if (raw.stateFile !== undefined && (typeof raw.stateFile !== 'string' || raw.stateFile.trim() === '')) {
    throw new Error('invalid stateFile: expected a non-empty string')
  }
  if (raw.logFile !== undefined && (typeof raw.logFile !== 'string' || raw.logFile.trim() === '')) {
    throw new Error('invalid logFile: expected a non-empty string')
  }
  if (raw.backupFile !== undefined && (typeof raw.backupFile !== 'string' || raw.backupFile.trim() === '')) {
    throw new Error('invalid backupFile: expected a non-empty string')
  }
  if (raw.chainFile !== undefined && (typeof raw.chainFile !== 'string' || raw.chainFile.trim() === '')) {
    throw new Error('invalid chainFile: expected a non-empty string')
  }

  const stateFile = raw.stateFile || defaultStateFile()
  return {
    channels,
    failureBudget,
    cooldownMs,
    giveUpBudget,
    // Default on: see `RecoveryPolicyConfig.tripOnRetryExhausted`. Only an
    // explicit `false` restores counting a spent retry budget as one failure.
    tripOnRetryExhausted: raw.tripOnRetryExhausted ?? true,
    stateFile,
    logFile: raw.logFile || defaultLogFile(stateFile),
    backupFile: raw.backupFile || defaultBackupFile(stateFile),
    chainFile: raw.chainFile || defaultChainFile(stateFile),
  }
}
