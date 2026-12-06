import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AtomicJsonStore, parseEntries } from '../../../src/main/storage/atomicJsonStore'
import {
  ACP_ANSWERED_KEPT,
  AcpThreadIndex,
  AcpTurnPlaces,
  DigestAcpThreadIndex,
  ReplayableAcpThreadIndex,
  acpAliasBaseShape,
  acpInitializeSchema,
  acpOriginSchema,
  acpProjectListSchema,
  acpPromptAnswerSchema,
  acpSessionIdSchema,
  asRecord,
  forgetUnloadedAcpAlias,
  sha256Digest,
  type AcpOrigin,
} from '../../../src/main/agents/acpAdapterState'

const makeOrigin = (n: number, overrides: Partial<AcpOrigin> = {}): AcpOrigin => ({
  messageId: `msg-${n}`,
  commandId: `cmd-${n}`,
  digest: `dig-${n}`,
  createdAt: `2026-12-06T00:00:${String(n).padStart(2, '0')}Z`,
  turn: n,
  attachments: [],
  ...overrides,
})

describe('acpAdapterState', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    while (tempDirs.length) {
      await rm(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('computes SHA-256 hex digests and narrows plain object records', () => {
    expect(sha256Digest('hello')).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824')
    expect(asRecord({ a: 1 })).toEqual({ a: 1 })
    expect(asRecord(null)).toBeUndefined()
    expect(asRecord(undefined)).toBeUndefined()
    expect(asRecord([1, 2])).toBeUndefined()
    expect(asRecord('text')).toBeUndefined()
  })

  it('validates shared ACP schemas and yields isolated default arrays per parse', () => {
    const aliasSchema = z.object({
      ...acpAliasBaseShape,
      origins: z.array(acpOriginSchema).default([]),
    })
    const first = aliasSchema.parse({
      projectId: 'p1',
      cwd: '/repo',
      title: 'T1',
      createdAt: '2026-12-06T00:00:00Z',
      modelId: 'm1',
    })
    const second = aliasSchema.parse({
      projectId: 'p2',
      cwd: '/repo',
      title: 'T2',
      createdAt: '2026-12-06T00:00:00Z',
      modelId: 'm1',
    })
    first.answeredRequestIds.push('req-1')
    first.origins.push(makeOrigin(0))
    expect(second.answeredRequestIds).toEqual([])
    expect(second.origins).toEqual([])
    expect(first.turns).toBe(0)

    expect(acpProjectListSchema.parse([])).toEqual([])
    expect(acpPromptAnswerSchema.parse({ stopReason: 'end_turn', extra: 1 })).toEqual({ stopReason: 'end_turn', extra: 1 })
    expect(acpSessionIdSchema.parse({ sessionId: 'sess-1', modes: [] })).toEqual({ sessionId: 'sess-1', modes: [] })
    expect(() => acpSessionIdSchema.parse({ sessionId: '' })).toThrow()
    expect(acpInitializeSchema.parse({
      protocolVersion: 1,
      agentCapabilities: { mcpCapabilities: { http: true }, promptCapabilities: { image: false } },
      vendor: 'ok',
    }).protocolVersion).toBe(1)
  })

  it('indexes origins and bounds answeredRequestIds in AcpThreadIndex', () => {
    const initialAnswered = Array.from({ length: ACP_ANSWERED_KEPT + 5 }, (_, i) => `r-${i}`)
    const alias = { origins: [makeOrigin(0), makeOrigin(1)], answeredRequestIds: initialAnswered }
    const index = new AcpThreadIndex(alias)

    expect(alias.answeredRequestIds).toHaveLength(ACP_ANSWERED_KEPT)
    expect(index.wasAnswered('r-0')).toBe(false)
    expect(index.wasAnswered('r-5')).toBe(true)
    expect(index.sent('cmd-0', 'other')?.messageId).toBe('msg-0')
    expect(index.sent('other', 'msg-1')?.commandId).toBe('cmd-1')

    const added = makeOrigin(2)
    index.add(added)
    expect(index.sent('cmd-2', 'other')).toBe(added)
    index.remove(added)
    expect(index.sent('cmd-2', 'msg-2')).toBeUndefined()
    expect(alias.origins).toHaveLength(2)

    index.answer('r-new')
    expect(index.wasAnswered('r-new')).toBe(true)
    expect(index.wasAnswered('r-5')).toBe(false)
    expect(alias.answeredRequestIds).toHaveLength(ACP_ANSWERED_KEPT)

    index.unanswer('r-new')
    expect(index.wasAnswered('r-new')).toBe(false)
    expect(alias.answeredRequestIds).not.toContain('r-new')
  })

  it('enforces maxOrigins cap on construction and add in AcpThreadIndex', () => {
    const alias = {
      origins: [makeOrigin(0), makeOrigin(1), makeOrigin(2), makeOrigin(3)],
      answeredRequestIds: [],
    }
    const index = new AcpThreadIndex(alias, 2)
    expect(alias.origins.map(o => o.messageId)).toEqual(['msg-2', 'msg-3'])
    expect(index.sent('cmd-0', 'msg-0')).toBeUndefined()
    expect(index.sent('cmd-2', 'msg-2')?.turn).toBe(2)

    index.add(makeOrigin(4))
    expect(alias.origins.map(o => o.messageId)).toEqual(['msg-3', 'msg-4'])
    expect(index.sent('cmd-2', 'msg-2')).toBeUndefined()
    expect(index.sent('cmd-4', 'msg-4')?.turn).toBe(4)
  })

  it('tracks digests in DigestAcpThreadIndex across init, add, and remove', () => {
    const first = makeOrigin(0, { digest: 'aaa' })
    const alias = { origins: [first], answeredRequestIds: [] }
    const index = new DigestAcpThreadIndex(alias)
    expect(index.containsDigest('aaa')).toBe(true)
    expect(index.containsDigest('bbb')).toBe(false)

    const second = makeOrigin(1, { digest: 'bbb' })
    index.add(second)
    expect(index.containsDigest('bbb')).toBe(true)

    index.remove(second)
    expect(index.containsDigest('bbb')).toBe(false)
    expect(index.containsDigest('aaa')).toBe(true)
  })

  it('matches replayed origins by turn+digest and falls back to unplaced digest in ReplayableAcpThreadIndex', () => {
    const first = makeOrigin(0, { digest: 'same', turn: 0 })
    const second = makeOrigin(1, { digest: 'same', turn: 2 })
    const alias = { origins: [first], answeredRequestIds: [] }
    const index = new ReplayableAcpThreadIndex(alias)
    index.add(second)

    const placed = new Set<string>()
    expect(index.replayed(2, 'same', placed)).toBe(second)
    expect(index.replayed(99, 'same', placed)).toBe(first)
    placed.add(first.messageId)
    expect(index.replayed(99, 'same', placed)).toBe(second)
    placed.add(second.messageId)
    expect(index.replayed(99, 'same', placed)).toBeUndefined()

    index.remove(second)
    expect(index.replayed(2, 'same', new Set())).toBe(first)
    index.remove(first)
    expect(index.replayed(0, 'same', new Set())).toBeUndefined()
  })

  it('assigns deterministic reply, thought, and tool keys in AcpTurnPlaces', () => {
    const places = new AcpTurnPlaces('cursor', 'u1')
    expect(places.reply()).toEqual({ id: 'cursor-reply-u1-0', opened: true })
    expect(places.reply()).toEqual({ id: 'cursor-reply-u1-0', opened: false })
    expect(places.thought()).toBe('u1-0')
    expect(places.thought()).toBe('u1-0')
    expect(places.reply()).toEqual({ id: 'cursor-reply-u1-1', opened: true })

    expect(places.knownTool('native-a')).toBeUndefined()
    expect(places.tool('native-a', true)).toBe('u1-0')
    expect(places.knownTool('native-a')).toBe('u1-0')
    // `opens: true` broke the previous reply segment
    expect(places.reply()).toEqual({ id: 'cursor-reply-u1-2', opened: true })
    // `opens: false` keeps the current reply open
    expect(places.tool('native-a', false)).toBe('u1-0')
    expect(places.reply()).toEqual({ id: 'cursor-reply-u1-2', opened: false })
    // `user()` breaks an open reply segment
    places.user()
    expect(places.reply()).toEqual({ id: 'cursor-reply-u1-3', opened: true })
  })

  it('removes an unloaded alias directly from disk without touching siblings', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-acp-state-'))
    tempDirs.push(dir)
    const store = new AtomicJsonStore(
      join(dir, 'aliases.json'),
      parseEntries(z.object({ title: z.string() })),
      () => ({}),
    )
    await store.write({ a: { title: 'keep' }, b: { title: 'drop' } })

    await forgetUnloadedAcpAlias(store, 'missing')
    expect(await store.read()).toEqual({ a: { title: 'keep' }, b: { title: 'drop' } })

    await forgetUnloadedAcpAlias(store, 'b')
    expect(await store.read()).toEqual({ a: { title: 'keep' } })
  })
})
