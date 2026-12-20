import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileChainStore, toChannels } from './chain.ts'

const dirs: string[] = []

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'daruma-chain-'))
  dirs.push(dir)
  return dir
}

describe('toChannels', () => {
  it('derives engine channels from entries', () => {
    expect(toChannels([
      { provider: 'mt', model: 'deepseek-v4-pro' },
      { provider: 'google', model: 'Gemini 3.5 Flash Lite' },
    ])).toEqual([
      { id: 'mt::deepseek-v4-pro', provider: 'mt', model: 'deepseek-v4-pro' },
      { id: 'google::Gemini 3.5 Flash Lite', provider: 'google', model: 'Gemini 3.5 Flash Lite' },
    ])
  })
})

describe('FileChainStore', () => {
  it('seeds from the config on first boot and records the file', () => {
    const file = join(scratch(), 'chain.json')
    const store = new FileChainStore(file, [{ provider: 'mt', model: 'glm-5.2' }])
    expect(store.get()).toEqual([{ provider: 'mt', model: 'glm-5.2' }])
    // The seed was recorded, so the file is now the source of truth.
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      channels: [{ provider: 'mt', model: 'glm-5.2' }],
    })
  })

  it('reads a persisted chain; a corrupt file falls back to the seed', () => {
    const dir = scratch()
    const file = join(dir, 'chain.json')
    writeFileSync(file, `${JSON.stringify({ channels: [{ provider: 'mt', model: 'x' }] })}\n`)
    expect(new FileChainStore(file).get()).toEqual([{ provider: 'mt', model: 'x' }])

    const corrupt = join(dir, 'corrupt.json')
    writeFileSync(corrupt, '{ not json')
    expect(new FileChainStore(corrupt, [{ provider: 'mt', model: 'seed' }]).get())
      .toEqual([{ provider: 'mt', model: 'seed' }])
  })

  it('set persists and get reflects the new chain', async () => {
    const file = join(scratch(), 'chain.json')
    const store = new FileChainStore(file)
    await store.set([{ provider: 'google', model: 'gemini-3.5-flash-lite' }])
    expect(store.get()).toEqual([{ provider: 'google', model: 'gemini-3.5-flash-lite' }])
    expect(JSON.parse(readFileSync(file, 'utf8')).channels).toHaveLength(1)
  })

  it('set rejects a malformed chain without touching the file', async () => {
    const file = join(scratch(), 'chain.json')
    const store = new FileChainStore(file, [{ provider: 'mt', model: 'seed' }])
    store.get()
    await expect(store.set([{ provider: '', model: 'x' } as never])).rejects.toThrow(/chain/)
    expect(store.get()).toEqual([{ provider: 'mt', model: 'seed' }])
  })
})
