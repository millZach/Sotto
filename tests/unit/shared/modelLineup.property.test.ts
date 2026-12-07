import { describe, expect, it } from 'vitest'

import { publicProviderEntityId, type AgentModel } from '../../../src/shared/agents'
import {
  compareVersions,
  inLineup,
  isRemovedAntigravityModel,
  markLegacyModels,
  modelInForce,
  modelLine,
  modelVersion,
  namesOwnModel,
  retiredModelSuccessor,
} from '../../../src/shared/modelLineup'
import type { ProviderId } from '../../../src/shared/providerIds'
import { assertProperty, pickCoveringAll, shrinkArray, type SeededRng } from './seededProperty'

/**
 * Property tests for model lineup ordering, legacy marking, retired successor selection,
 * and removed Antigravity non-Gemini recovery (src/shared/modelLineup.ts, ADR-0171, ADR-0212, #2770, a1b694b30).
 *
 * Historical bug classes covered:
 * - Version comparisons mishandling multi-part versions or trailing zeros (e.g. 5.1 vs 5.1.0 vs 5.10).
 * - Long-context labels ("with 1M context") splitting a model into a separate line or failing to
 *   resolve a retired `[1m]` variant back to its ready base model.
 * - Recommended models being marked legacy or falsely marking non-recommended models of the same line legacy.
 * - Removed Antigravity non-Gemini models (Claude/GPT) failing to recover to ready Gemini or
 *   clobbering saved choices while Antigravity is disconnected.
 * - Custom user-named IDs being silently redirected to the provider default once absent from the catalog,
 *   while own-shape retired IDs (e.g. `claude-fable-5-1`, `gpt-5.5`) must still recover.
 */

const CLAUDE_LINES = ['Opus', 'Sonnet', 'Haiku', 'Fable'] as const
const CODEX_LINES = ['GPT-Sol', 'GPT-Terra', 'GPT-Astra', 'GPT-Luna'] as const
const LONG_CONTEXT_DECORATIONS = ['', ' with 1M context', ' (1M context)', ' (with 1m context)'] as const

function makeModel(provider: ProviderId, value: string, name: string, extra: Partial<AgentModel> = {}): AgentModel {
  return {
    id: publicProviderEntityId(provider, 'model', value),
    provider: provider === 'claude' ? 'Claude Code' : provider === 'codex' ? 'Codex' : provider === 'antigravity' ? 'Antigravity' : 'Grok',
    providerId: provider,
    name,
    ready: true,
    ...extra,
  }
}

function randomVersion(rng: SeededRng): number[] {
  const parts = rng.int(0, 3)
  return Array.from({ length: parts }, () => rng.int(0, 12))
}

function formatVersion(parts: readonly number[]): string {
  return parts.join('.')
}

/** Independent numeric part-by-part version oracle (catches lexicographic 5.10 < 5.2 regressions). */
function compareVersionOracle(left: readonly number[], right: readonly number[]): -1 | 0 | 1 {
  const len = Math.max(left.length, right.length)
  for (let index = 0; index < len; index++) {
    const l = left[index] ?? 0
    const r = right[index] ?? 0
    if (l !== r) return l > r ? 1 : -1
  }
  return 0
}

function preferredReady(models: readonly AgentModel[]): AgentModel {
  return models.find(model => model.recommended) ?? models[0]!
}

describe('modelLineup properties', () => {
  it('orders versions as a total preorder with trailing-zero equivalence and normalizes model lines across decorations', () => {
    interface VersionCase {
      readonly a: number[]
      readonly b: number[]
      readonly c: number[]
      readonly line: string
      readonly sep: string
      readonly decoration: string
      readonly upper: boolean
    }

    assertProperty<VersionCase>({
      name: 'compareVersions total preorder and modelLine / modelVersion canonicalization',
      seed: 0x701b2201,
      trials: 140,
      generate: rng => ({
        a: randomVersion(rng),
        b: randomVersion(rng),
        c: randomVersion(rng),
        line: rng.pick(['Opus', 'Sonnet', 'Fable', 'GPT Sol', 'GPT Codex Spark']),
        sep: rng.pick([' ', '-', '  ', '_']),
        decoration: rng.pick(LONG_CONTEXT_DECORATIONS),
        upper: rng.bool(),
      }),
      check: ({ a, b, c, line, sep, decoration, upper }) => {
        // Independent numeric part-by-part order (distinct from lexicographic string order where "5.10" < "5.2").
        expect(Math.sign(compareVersions(a, b))).toBe(compareVersionOracle(a, b))
        expect(compareVersions([5, 10], [5, 2])).toBeGreaterThan(0)
        expect(compareVersions([5, 2], [5, 10])).toBeLessThan(0)
        // Total preorder: reflexive, antisymmetric, transitive.
        expect(compareVersions(a, a)).toBe(0)
        expect(Math.sign(compareVersions(a, b)) + Math.sign(compareVersions(b, a))).toBe(0)
        if (compareVersions(a, b) >= 0 && compareVersions(b, c) >= 0) {
          expect(compareVersions(a, c)).toBeGreaterThanOrEqual(0)
        }
        // Trailing zeros do not change version rank.
        expect(compareVersions([...a, 0], a)).toBe(0)
        expect(compareVersions([...a, 0, 0], a)).toBe(0)

        const versionText = a.length > 0 ? formatVersion(a) : '5.2'
        const baseName = `${line} ${versionText}`
        const decorated = `${(upper ? line.toUpperCase() : line.toLowerCase()).replaceAll(' ', sep)}${sep}${versionText}${decoration}`
        expect(modelLine(decorated)).toBe(modelLine(baseName))
        expect(modelLine(baseName)).toBe(line.toLowerCase())

        // modelVersion reads from name first, falling back to id only when name has no version.
        const expectedVersion = versionText.split('.').map(Number)
        expect(modelVersion({ id: 'claude:9.9', name: baseName })).toEqual(expectedVersion)
        expect(modelVersion({ id: `claude-${versionText}`, name: line })).toEqual(expectedVersion)
        expect(modelVersion({ id: 'claude-alias', name: line })).toEqual([])
      },
    })
  })

  it('marks legacy models strictly against newer non-recommended peers, preserves identity, and is idempotent', () => {
    assertProperty<AgentModel[]>({
      name: 'markLegacyModels oracle, recommended exemption, reference preservation, and idempotence',
      seed: 0x701b2202,
      trials: 120,
      generate: rng => {
        const provider: ProviderId = rng.bool() ? 'claude' : 'codex'
        const count = rng.int(1, 14)
        const lines = provider === 'claude' ? CLAUDE_LINES : CODEX_LINES
        const models: AgentModel[] = []
        for (let index = 0; index < count; index++) {
          const line = rng.pick(lines)
          const major = rng.int(4, 12)
          const minor = rng.bool(0.75) ? rng.int(0, 12) : undefined
          const version = minor === undefined ? `${major}` : `${major}.${minor}`
          const recommended = rng.bool(0.16)
          const decoration = provider === 'claude' ? rng.pick(LONG_CONTEXT_DECORATIONS) : ''
          const name = provider === 'claude'
            ? (recommended && rng.bool(0.5) ? 'Default (recommended)' : `${line} ${version}${decoration}`)
            : `${line.replace('-', `-${version}-`)}`
          const staleLegacy = rng.bool(0.35)
          models.push(makeModel(
            provider,
            `${line.toLowerCase()}-${index}-${version}`,
            name,
            {
              ...(recommended ? { recommended: true } : {}),
              ...(staleLegacy ? { legacy: true } : {}),
            },
          ))
        }
        return models
      },
      shrink: shrinkArray,
      check: models => {
        const marked = markLegacyModels(models)
        expect(marked).toHaveLength(models.length)

        for (let index = 0; index < models.length; index++) {
          const before = models[index]!
          const after = marked[index]!
          expect(after.id).toBe(before.id)
          expect(after.name).toBe(before.name)

          const line = modelLine(before.name)
          const version = modelVersion(before)
          const hasNewerPeer = models.some(peer =>
            !peer.recommended
            && modelLine(peer.name) === line
            && compareVersionOracle(modelVersion(peer), version) > 0,
          )
          const expectedLegacy = !before.recommended && hasNewerPeer

          expect(after.legacy === true).toBe(expectedLegacy)
          if (!expectedLegacy) expect('legacy' in after).toBe(false)
          if (expectedLegacy === (before.legacy === true)) {
            expect(after).toBe(before)
          }
        }

        // Second pass must be an exact reference-preserving no-op.
        const second = markLegacyModels(marked)
        for (let index = 0; index < marked.length; index++) {
          expect(second[index]).toBe(marked[index])
        }
      },
    })
  })

  it('recovers retired lineup models and removed Antigravity non-Gemini models while keeping ready, custom, and disconnected choices intact', () => {
    const recoveryModes = [
      'ready-exact',
      'ready-1m-variant',
      'retired-1m-with-ready-base',
      'retired-same-line',
      'retired-catalog-fallback',
      'dropped-own-shape-fallback',
      'dropped-custom-same-line-moves',
      'dropped-custom-stays',
      'non-lineup-provider',
      'disconnected-lineup',
      'antigravity-removed-recovers',
      'antigravity-removed-disconnected',
      'antigravity-gemini-kept',
    ] as const
    type RecoveryMode = (typeof recoveryModes)[number]
    const seen = new Set<RecoveryMode>()

    interface RecoveryCase {
      readonly mode: RecoveryMode
      readonly models: AgentModel[]
      readonly chosenId: string
      readonly expectedId: string
      readonly expectSuccessorDefined: boolean
    }

    assertProperty<RecoveryCase>({
      name: 'modelInForce, retiredModelSuccessor, namesOwnModel, and isRemovedAntigravityModel invariants',
      seed: 0x701b2203,
      trials: 140,
      generate: rng => {
        const mode = pickCoveringAll(rng, recoveryModes, seen)
        const hasRecommendedClaude = rng.bool()
        const claudeDefault = makeModel('claude', 'default', 'Default (recommended)', { recommended: true })
        const claudeOpusOld = makeModel('claude', 'claude-opus-5', 'Opus 5')
        const claudeOpusNew = makeModel('claude', 'opus', 'Opus 5.5')
        const claudeSonnet = makeModel('claude', 'sonnet', 'Sonnet 5.5')
        const claudeFable = makeModel('claude', 'fable', 'Fable 5.2')
        const codexSolOld = makeModel('codex', 'gpt-6-sol', 'GPT-6-Sol')
        const codexSolNew = makeModel('codex', 'gpt-6.1-sol', 'GPT-6.1-Sol')
        const codexTerra = makeModel('codex', 'gpt-6.1-terra', 'GPT-6.1 Terra', { recommended: rng.bool() })
        const grokModel = makeModel('grok', 'grok-4', 'Grok 4')
        const grokRetired = makeModel('grok', 'grok-3', 'Grok 3', { ready: false })
        const agFlash = makeModel('antigravity', 'gemini-3.8-flash', 'Gemini 3.8 Flash')
        const agNeon = makeModel('antigravity', 'gemini-4-neon', 'Gemini 4 Neon', { recommended: rng.bool() })
        const agRemoved = makeModel('antigravity', 'claude-opus-5-5', 'Claude Opus 5.5', { ready: false })

        const baseCatalog = rng.shuffle([
          ...(hasRecommendedClaude ? [claudeDefault] : []),
          claudeOpusOld,
          claudeOpusNew,
          claudeSonnet,
          claudeFable,
          codexSolOld,
          codexSolNew,
          codexTerra,
          grokModel,
          grokRetired,
          agFlash,
          agNeon,
          agRemoved,
        ])

        if (mode === 'ready-exact') {
          const picked = rng.pick([claudeOpusNew, codexSolNew, grokModel, agFlash])
          return { mode, models: baseCatalog, chosenId: picked.id, expectedId: picked.id, expectSuccessorDefined: inLineup(picked) }
        }
        if (mode === 'ready-1m-variant') {
          const variant = publicProviderEntityId('claude', 'model', 'opus[1m]')
          return { mode, models: baseCatalog, chosenId: variant, expectedId: variant, expectSuccessorDefined: true }
        }
        if (mode === 'retired-1m-with-ready-base') {
          // Catalog explicitly lists the [1m] entry as unready while its base (`claude-opus-5`, older than Opus 5.5) is ready.
          // Base-model precedence must recover to the exact ready base, not jump to Opus 5.5.
          const retiredVariant = makeModel('claude', 'claude-opus-5[1m]', 'Opus 5 with 1M context', { ready: false })
          return {
            mode,
            models: [...baseCatalog, retiredVariant],
            chosenId: retiredVariant.id,
            expectedId: claudeOpusOld.id,
            expectSuccessorDefined: true,
          }
        }
        if (mode === 'retired-same-line') {
          const useClaude = rng.bool()
          const retired = useClaude
            ? makeModel('claude', 'claude-opus-4-8', 'Opus 4.8', { ready: false })
            : makeModel('codex', 'gpt-5.6-sol', 'GPT-5.6-Sol', { ready: false })
          return {
            mode,
            models: [...baseCatalog, retired],
            chosenId: retired.id,
            expectedId: useClaude ? claudeOpusNew.id : codexSolNew.id,
            expectSuccessorDefined: true,
          }
        }
        if (mode === 'retired-catalog-fallback') {
          // A catalog-listed retired Claude model whose line has no ready peer falls back to recommended else first ready.
          const retired = makeModel('claude', 'claude-mystery-1', 'Mystery 1', { ready: false })
          const catalog = [...baseCatalog, retired]
          const readyClaude = catalog.filter(m => m.ready && m.providerId === 'claude')
          const fallback = preferredReady(readyClaude)
          return { mode, models: catalog, chosenId: retired.id, expectedId: fallback.id, expectSuccessorDefined: true }
        }
        if (mode === 'dropped-own-shape-fallback') {
          // Dropped from catalog, no matching line, but ID matches Codex's own shape (`codex-spark-1` / `gpt-5.5`).
          const droppedId = publicProviderEntityId('codex', 'model', rng.bool() ? 'gpt-5.5' : 'codex-spark-1')
          const readyCodex = baseCatalog.filter(m => m.ready && m.providerId === 'codex')
          const fallback = preferredReady(readyCodex)
          return { mode, models: baseCatalog, chosenId: droppedId, expectedId: fallback.id, expectSuccessorDefined: true }
        }
        if (mode === 'dropped-custom-same-line-moves') {
          // A custom absent ID (`namesOwnModel === false`) still moves when a ready model of its own line exists (ADR-0171).
          const customOldId = publicProviderEntityId('claude', 'model', 'custom-lantern-1')
          const customNew = makeModel('claude', 'custom-lantern-2', 'Custom Lantern 2')
          const customMid = makeModel('claude', 'custom-lantern-1-5', 'Custom Lantern 1.5')
          const catalog = rng.shuffle([...baseCatalog, customMid, customNew])
          return { mode, models: catalog, chosenId: customOldId, expectedId: customNew.id, expectSuccessorDefined: true }
        }
        if (mode === 'dropped-custom-stays') {
          // Dropped custom user-named ID whose line has no ready peer must stay unchanged.
          const customId = publicProviderEntityId(rng.bool() ? 'claude' : 'codex', 'model', 'custom-coordinator-model')
          return { mode, models: baseCatalog, chosenId: customId, expectedId: customId, expectSuccessorDefined: true }
        }
        if (mode === 'non-lineup-provider') {
          return { mode, models: baseCatalog, chosenId: grokRetired.id, expectedId: grokRetired.id, expectSuccessorDefined: false }
        }
        if (mode === 'disconnected-lineup') {
          const disconnected = baseCatalog.map(m => m.providerId === 'claude' ? { ...m, ready: false } : m)
          const retiredId = publicProviderEntityId('claude', 'model', 'claude-fable-5-1')
          return { mode, models: disconnected, chosenId: retiredId, expectedId: retiredId, expectSuccessorDefined: false }
        }
        if (mode === 'antigravity-removed-recovers') {
          const removedId = rng.bool()
            ? publicProviderEntityId('antigravity', 'model', 'claude-opus-5-5')
            : publicProviderEntityId('antigravity', 'model', 'gpt-oss-120b-medium')
          // Include an unguarded ready non-Gemini Antigravity decoy (even marked recommended) so recovery must filter to Gemini only.
          const decoyNonGemini = makeModel('antigravity', 'claude-sonnet-5-5', 'Claude Sonnet 5.5', { ready: true, recommended: true })
          const catalog = [decoyNonGemini, ...baseCatalog]
          const geminiIds = new Set([agFlash.id, agNeon.id])
          const readyGemini = catalog.filter(m => m.ready && geminiIds.has(m.id))
          const expected = preferredReady(readyGemini).id
          return { mode, models: catalog, chosenId: removedId, expectedId: expected, expectSuccessorDefined: false }
        }
        if (mode === 'antigravity-removed-disconnected') {
          const noReadyGemini = baseCatalog.map(m => m.providerId === 'antigravity' ? { ...m, ready: false } : m)
          const removedId = publicProviderEntityId('antigravity', 'model', 'gpt-oss-120b-medium')
          return { mode, models: noReadyGemini, chosenId: removedId, expectedId: removedId, expectSuccessorDefined: false }
        }
        // antigravity-gemini-kept: even if a specific Gemini model is not ready, it is NOT a removed non-Gemini model.
        const unreadyGemini = makeModel('antigravity', 'gemini-3.0-pro', 'Gemini 3.0 Pro', { ready: false })
        return {
          mode,
          models: [...baseCatalog, unreadyGemini],
          chosenId: unreadyGemini.id,
          expectedId: unreadyGemini.id,
          expectSuccessorDefined: false,
        }
      },
      check: ({ mode, models, chosenId, expectedId, expectSuccessorDefined }) => {
        expect(modelInForce(models, '')).toBe('')
        const resolved = modelInForce(models, chosenId)
        expect(resolved).toBe(expectedId)
        // Idempotence: applying modelInForce a second time never moves an already-resolved choice.
        expect(modelInForce(models, resolved)).toBe(resolved)

        const successor = retiredModelSuccessor(models, chosenId)
        expect(successor !== undefined).toBe(expectSuccessorDefined)

        if (mode === 'dropped-own-shape-fallback') {
          expect(namesOwnModel(chosenId)).toBe(true)
        }
        if (mode === 'dropped-custom-same-line-moves') {
          expect(namesOwnModel(chosenId)).toBe(false)
          expect(retiredModelSuccessor(models, chosenId, undefined, false)?.id).toBe(expectedId)
        }
        if (mode === 'dropped-custom-stays') {
          expect(namesOwnModel(chosenId)).toBe(false)
          expect(retiredModelSuccessor(models, chosenId, undefined, false)).toBeUndefined()
        }
        if (mode === 'antigravity-removed-recovers' || mode === 'antigravity-removed-disconnected') {
          expect(isRemovedAntigravityModel(chosenId)).toBe(true)
          expect(isRemovedAntigravityModel('gpt-oss-120b-medium', 'antigravity')).toBe(true)
          expect(isRemovedAntigravityModel('GEMINI-4-NEON', 'antigravity')).toBe(false)
        }
        if (mode === 'antigravity-gemini-kept') {
          expect(isRemovedAntigravityModel(chosenId)).toBe(false)
        }
      },
    })
    expect(seen.size).toBe(recoveryModes.length)
  })
})
