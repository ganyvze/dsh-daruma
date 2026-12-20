/**
 * Failover-chain store: the ordered channel chain the settings UI edits.
 *
 * The chain lives in a JSON file next to the channel-health state so an edit
 * neither reloads the plugin (a Config edit would discard the in-memory
 * failover state, see src/status.ts) nor depends on the profile patch layer.
 * `cordis.patch.yml` `channels` seeds the file on first boot; after that the
 * file is the single source of truth, exactly like the backup-channel file.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { modelId, type Channel } from 'daruma-core'
import { channelIdOf } from './mapping.ts'
import type { ChannelEntry } from './config.ts'
import { parseChannelEntries } from './config.ts'

/** Persisted shape: `{ channels: [{ provider, model }] }`. */
interface ChainDocument {
  channels: readonly ChannelEntry[]
}

/** One chain entry as the UI and RPC exchange it. */
export type ChainEntry = ChannelEntry

/** Convert UI entries into engine channels (id + normalized model). */
export function toChannels(entries: readonly ChainEntry[]): Channel[] {
  return entries.map((entry) => ({
    id: channelIdOf(entry.provider, entry.model),
    provider: entry.provider,
    model: modelId(entry.model),
  }))
}

/**
 * Backup storage in a JSON file. Read once and cached; writes go through a
 * temp file and a rename, like the channel-health store. A missing,
 * unreadable, or malformed file reads as "no chain" — a first boot then
 * starts from the seed the config supplied.
 */
export class FileChainStore {
  private loaded = false
  private entries: readonly ChannelEntry[] = []

  constructor(
    private readonly file: string,
    private readonly seed: readonly ChainEntry[] = [],
  ) {}

  private load(): void {
    if (this.loaded) return
    this.loaded = true
    try {
      if (!existsSync(this.file) || !statSync(this.file).isFile()) return
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<ChainDocument>
      this.entries = parseChannelEntries(raw.channels)
    } catch {
      // Corrupt file: no chain.
    }
  }

  private persist(next: readonly ChainEntry[]): void {
    mkdirSync(dirname(this.file), { recursive: true })
    const serialized = `${JSON.stringify({ channels: next }, null, 2)}\n`
    const temporary = `${this.file}.tmp-${process.pid}`
    writeFileSync(temporary, serialized, { mode: 0o600 })
    try {
      renameSync(temporary, this.file)
    } catch {
      writeFileSync(this.file, serialized, { mode: 0o600 })
      try { unlinkSync(temporary) } catch { /* best effort cleanup */ }
    }
    try { chmodSync(this.file, 0o600) } catch { /* not supported everywhere */ }
  }

  /** The current chain, seeded from the config on first boot. */
  get(): readonly ChainEntry[] {
    this.load()
    if (this.entries.length === 0 && this.seed.length > 0) {
      // First boot with no chain file: adopt the configured chain and record
      // it, so the file is the one source of truth from here on.
      this.entries = [...this.seed]
      try {
        this.persist(this.entries)
      } catch {
        // Best effort: the in-memory chain still works this session.
      }
    }
    return this.entries
  }

  /** Replace the chain; the write failure is reported to the caller, since
   * the user just edited the chain in the UI and must see it did not stick. */
  async set(next: readonly ChainEntry[]): Promise<void> {
    this.entries = parseChannelEntries(next)
    this.persist(this.entries)
  }
}
