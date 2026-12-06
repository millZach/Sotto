// @vitest-environment node
/**
 * Formal finite-state invariant proofs and counterexample regressions for ADR-0004 permission ceilings across
 * Watcher (`WatcherService`) and Delegation (`DelegationService`).
 *
 * Invariants verified exhaustively over every combination of `newThreadRuntimeMode`, caller mode, paired-host hold,
 * `model.runtimeModes` subset (including empty and omitted), and explicit requested permission:
 * 1. Safety: no admitted runtime mode is ever wider than the effective ceiling, and every admitted mode is offered by the model.
 * 2. Completeness: admission succeeds if and only if an offered mode satisfies the ceiling (and matches any explicit ask),
 *    and refusals produce the exact expected permission refusal code rather than swallowing unexpected errors.
 * 3. Monotonicity: narrowing `newThreadRuntimeMode`, narrowing the caller's mode, or adding a paired-host hold never turns a
 *    refusal into an admission and never widens the admitted mode.
 */
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DelegationService, type DelegationCoordinator, type DelegationServiceOptions } from '../../../src/main/agents/delegation'
import { HERMES_RUNTIME_MODES } from '../../../src/main/agents/hermesModels'
import { WatcherService } from '../../../src/main/agents/watcher'
import type { AgentControl } from '../../../src/main/agents/control'
import type { WorkspaceHost } from '../../../src/main/agents/workspace'
import { EMPTY_AGENT_HOST, type AgentCommand, type AgentHostSnapshot, type AgentModel, type AgentRuntimeMode, type AgentThread } from '../../../src/shared/agents'
import { HOST_CEILING_HOLD_WORDS, type HostCeilingHold } from '../../../src/shared/desktopDefaults'
import { RUNTIME_MODE_ORDER } from '../../../src/shared/newThreadDefaults'
import { emptyWatcherRecord, watcherRecordSchema, type WatcherRecord } from '../../../src/shared/watcher'
import type { WatcherRemoteHosts } from '../../../src/shared/watcherHost'
import type { WorkerRoleChoices } from '../../../src/shared/workerRoles'

const HOST = '11111111-1111-4111-8111-111111111111'
const REMOTE = '22222222-2222-4222-8222-222222222222'
const AT = '2026-12-05T20:00:00.000Z'
const CONFIGURED_MODES: readonly (AgentRuntimeMode | undefined)[] = [undefined, ...RUNTIME_MODE_ORDER]
const EXPLICIT_MODES: readonly (AgentRuntimeMode | undefined)[] = [undefined, ...RUNTIME_MODE_ORDER]
type ModeShape = { readonly key: string; readonly runtimeModes: readonly AgentRuntimeMode[] | undefined; readonly offered: readonly AgentRuntimeMode[] }
const MODEL_MODE_SHAPES: readonly ModeShape[] = (() => {
  const shapes: ModeShape[] = [
    { key: 'omitted', runtimeModes: undefined, offered: [] },
    { key: 'empty', runtimeModes: [], offered: [] },
  ]
  for (let mask = 1; mask < 1 << RUNTIME_MODE_ORDER.length; mask++) {
    const offered = RUNTIME_MODE_ORDER.filter((_, bit) => (mask & (1 << bit)) !== 0)
    shapes.push({ key: offered.join(','), runtimeModes: offered, offered })
  }
  return shapes
})()

type PermissionOutcome = { readonly kind: 'admitted'; readonly mode: AgentRuntimeMode } | { readonly kind: 'refused'; readonly code: 'PERMISSION_TOO_WIDE' | 'PERMISSION_NOT_COMPARABLE' }

function runPermissionCheck<T>(invoke: () => T, extract: (result: T) => AgentRuntimeMode): PermissionOutcome {
  let returned: T
  try {
    returned = invoke()
  } catch (error) {
    const result = error && typeof error === 'object' && 'result' in error ? (error as { result?: { status?: unknown; code?: unknown } }).result : undefined
    if (result?.status === 'refused' && (result.code === 'PERMISSION_TOO_WIDE' || result.code === 'PERMISSION_NOT_COMPARABLE')) {
      return { kind: 'refused', code: result.code }
    }
    throw error
  }
  return { kind: 'admitted', mode: extract(returned) }
}

function expectedPermissionOutcome(shape: ModeShape, effectiveRank: number, explicit: AgentRuntimeMode | undefined): PermissionOutcome {
  if (shape.offered.length === 0 || (explicit !== undefined && !shape.offered.includes(explicit))) {
    return { kind: 'refused', code: 'PERMISSION_NOT_COMPARABLE' }
  }
  const bestAllowed = shape.offered.filter(mode => rank(mode) <= effectiveRank).at(-1) ?? null
  if (explicit === undefined) {
    return bestAllowed ? { kind: 'admitted', mode: bestAllowed } : { kind: 'refused', code: 'PERMISSION_TOO_WIDE' }
  }
  return rank(explicit) <= effectiveRank ? { kind: 'admitted', mode: explicit } : { kind: 'refused', code: 'PERMISSION_TOO_WIDE' }
}

const rank = (mode: AgentRuntimeMode): number => RUNTIME_MODE_ORDER.indexOf(mode)
const modelWith = (runtimeModes: readonly AgentRuntimeMode[] | undefined, patch: Partial<AgentModel> = {}): AgentModel => ({
  id: 'hermes:model', provider: 'Hermes', providerId: 'hermes', name: 'Synthetic model', ready: true,
  reasoningEfforts: [], ...(runtimeModes !== undefined ? { runtimeModes: [...runtimeModes] } : {}), ...patch,
})

const roots: string[] = []
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  for (const root of roots.splice(0)) {
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !root.includes('sotto-perm-ceiling-')) throw new Error('Unexpected test directory')
    await rm(root, { recursive: true, force: true })
  }
})

type WatcherPermissionInternal = {
  permission(
    model: AgentModel | undefined,
    explicit?: { kind: 'runtime'; mode: AgentRuntimeMode },
    limits?: { readonly base?: AgentRuntimeMode; readonly paired?: 'approval-required' },
  ): { kind: 'runtime'; mode: AgentRuntimeMode } | { kind: 'provider'; choiceId: string }
}

type DelegationPermissionInternal = {
  permission(model: AgentModel, caller: AgentThread, models: readonly AgentModel[], explicit?: AgentRuntimeMode): { runtimeMode?: AgentRuntimeMode; providerMode?: string }
  heldToCeiling(wanted: AgentRuntimeMode, model: AgentModel, caller: AgentThread, models: readonly AgentModel[]): { mode: AgentRuntimeMode } | undefined
}

function watcherHarness(options: {
  newThreadRuntimeMode?: AgentRuntimeMode
  models?: readonly AgentModel[]
  remote?: WatcherRemoteHosts
} = {}) {
  const watcher = { hostId: HOST, threadId: 'watcher' }
  const requestId = '33333333-3333-4333-8333-333333333333'
  let record: WatcherRecord = emptyWatcherRecord()
  record.current = { target: watcher, projectId: 'project', provider: 'codex', creationOperationId: '44444444-4444-4444-8444-444444444444', createdAt: AT }
  record.requests = [{ id: requestId, watcher, rootUserMessageId: 'u-1', state: 'active', createdAt: AT, closedAt: null, participants: [] }]
  let configured = options.newThreadRuntimeMode
  const capabilities = { ...EMPTY_AGENT_HOST.capabilities, threads: true, submit: true, reconcile: true, observe: true }
  const snapshot: AgentHostSnapshot = {
    ...EMPTY_AGENT_HOST,
    hostId: HOST,
    connected: true,
    capabilities,
    models: [...(options.models ?? [])],
    projects: [{ id: 'project', title: 'Project', path: 'C:\\synthetic\\project' }],
    threads: [{
      id: watcher.threadId, projectId: 'project', providerId: 'codex', title: 'Watcher', kind: 'watcher',
      modelId: 'codex:model', status: 'idle', runtimeMode: 'approval-required',
      messages: [{ id: 'u-1', role: 'user', text: 'Start a worker.', createdAt: AT }], requests: [],
    }],
  }
  const commands: AgentCommand[] = []
  const update = (change: (next: WatcherRecord) => void): void => {
    const next = structuredClone(record)
    change(next)
    record = watcherRecordSchema.parse(next)
  }
  const control = {
    watcherRecords: { copy: () => structuredClone(record), view: () => record, mutate: update, update: async (change: (next: WatcherRecord) => void) => update(change) },
    hostId: () => HOST,
    configuration: () => ({ newThreadRuntimeMode: configured }),
    watcherSnapshot: () => snapshot,
    hostThreadsOf: () => undefined,
    shell: () => ({ host: snapshot }),
    hostView: () => snapshot,
    useWatcher: () => () => undefined,
    subscribe: () => () => undefined,
    commandFromWatcher: async (command: AgentCommand, origin: { guard: () => void }) => {
      origin.guard()
      commands.push(command)
      return { host: snapshot }
    },
    hasPendingThreadWork: () => false,
    cancelWatcherQueue: async () => undefined,
    refreshWatcherObservation: () => undefined,
    watcherSendRecords: () => ({ deliveries: [], followups: [] }),
  } as unknown as AgentControl
  const service = new WatcherService({ directory: '', control, host: {} as WorkspaceHost, historyEnabled: () => false })
  if (options.remote) service.useRemoteHosts(options.remote)
  cleanups.push(() => service.close())
  return {
    service,
    requestId,
    watcherId: watcher.threadId,
    commands,
    setConfigured: (mode: AgentRuntimeMode | undefined) => { configured = mode },
  }
}

async function delegationHarness(options: {
  configured?: AgentRuntimeMode
  callerMode?: AgentRuntimeMode
  models?: readonly AgentModel[]
  serviceOptions?: Partial<DelegationServiceOptions>
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'sotto-perm-ceiling-'))
  roots.push(root)
  let configured = options.configured
  const models = [...(options.models ?? [
    modelWith(RUNTIME_MODE_ORDER, { id: 'codex:model', provider: 'Codex', providerId: 'codex' }),
    modelWith(HERMES_RUNTIME_MODES, { id: 'hermes:model', provider: 'Hermes', providerId: 'hermes' }),
  ])]
  const parent: AgentThread = {
    id: 'parent', projectId: 'project', providerId: 'codex', title: 'Parent', modelId: 'codex:model',
    status: 'idle', runtimeMode: options.callerMode ?? 'approval-required',
    messages: [{ id: 'parent-ask', role: 'user', text: 'Delegate this.', createdAt: AT }], requests: [],
  }
  const snapshot: AgentHostSnapshot = {
    ...EMPTY_AGENT_HOST, connected: true, models,
    projects: [{ id: 'project', title: 'Project', path: join(root, 'project') }],
    threads: [parent],
  }
  const commands: AgentCommand[] = []
  const control: DelegationCoordinator = {
    hostId: () => HOST,
    watcherSnapshot: () => snapshot,
    configuration: () => ({ newThreadRuntimeMode: configured }),
    useDelegation: () => () => undefined,
    commandFromDelegation: async (command, guard) => { guard(); commands.push(command); return { host: snapshot } as never },
    hasPendingThreadWork: () => false,
    hasUserDraft: () => false,
    refreshDelegationObservation: () => undefined,
    deliverWakeUp: async () => undefined,
  }
  let hostHold: HostCeilingHold | undefined
  const service = new DelegationService({
    directory: root, control,
    host: { setDelegatedBy: async () => undefined, threadMessage: () => undefined },
    historyEnabled: () => true,
    newThreadCeiling: () => hostHold ? { mode: 'approval-required', held: hostHold } : { mode: configured ?? 'approval-required' },
    ...options.serviceOptions,
  })
  cleanups.push(() => service.close())
  await service.recover()
  return {
    service, parent, snapshot, commands,
    setConfigured: (mode: AgentRuntimeMode | undefined) => { configured = mode },
    setCallerMode: (mode: AgentRuntimeMode) => { parent.runtimeMode = mode },
    setHostHold: (hold: HostCeilingHold | undefined) => { hostHold = hold },
  }
}

describe('ADR-0004 permission ceiling formal invariants', () => {
  it('proves safety, completeness, and monotonicity exhaustively for WatcherService across all 850 states', () => {
    const h = watcherHarness()
    const internal = h.service as unknown as WatcherPermissionInternal
    const outcomes = new Map<string, AgentRuntimeMode | null>()
    const stateKey = (configured: AgentRuntimeMode | undefined, paired: 'approval-required' | undefined, shapeKey: string, explicit: AgentRuntimeMode | undefined) =>
      `${configured ?? 'unset'}|${paired ?? 'none'}|${shapeKey}|${explicit ?? 'default'}`

    let checked = 0
    for (const configured of CONFIGURED_MODES) {
      h.setConfigured(configured)
      for (const paired of [undefined, 'approval-required'] as const) {
        const effectiveRank = Math.min(rank(configured ?? 'approval-required'), paired ? rank(paired) : rank('full-access'))
        for (const shape of MODEL_MODE_SHAPES) {
          const model = modelWith(shape.runtimeModes)
          for (const explicit of EXPLICIT_MODES) {
            checked++
            const outcome = runPermissionCheck(
              () => internal.permission(model, explicit ? { kind: 'runtime', mode: explicit } : undefined, paired ? { paired } : {}),
              result => {
                if (result.kind !== 'runtime') throw new Error(`Expected runtime permission, got ${result.kind}`)
                return result.mode
              },
            )
            const admitted = outcome.kind === 'admitted' ? outcome.mode : null
            outcomes.set(stateKey(configured, paired, shape.key, explicit), admitted)

            const expected = expectedPermissionOutcome(shape, effectiveRank, explicit)

            // Safety + completeness: exact admission or exact refusal code, never wider than effective ceiling.
            expect(outcome, `Watcher state ${stateKey(configured, paired, shape.key, explicit)}`).toEqual(expected)
            if (admitted !== null) {
              expect(shape.offered).toContain(admitted)
              expect(rank(admitted)).toBeLessThanOrEqual(effectiveRank)
            }
          }
        }
      }
    }
    expect(checked).toBe(850)

    // Monotonicity: tightening configured default or adding a paired-host hold never turns refusal into admission or widens mode.
    for (const shape of MODEL_MODE_SHAPES) {
      for (const explicit of EXPLICIT_MODES) {
        for (const wide of RUNTIME_MODE_ORDER) {
          for (const narrow of RUNTIME_MODE_ORDER) {
            if (rank(narrow) > rank(wide)) continue
            for (const paired of [undefined, 'approval-required'] as const) {
              const a = outcomes.get(stateKey(narrow, paired, shape.key, explicit))!
              const b = outcomes.get(stateKey(wide, paired, shape.key, explicit))!
              if (b === null) expect(a, `Tightening default ${wide}->${narrow} must not admit`).toBeNull()
              else if (a !== null) expect(rank(a)).toBeLessThanOrEqual(rank(b))
            }
          }
          const withHold = outcomes.get(stateKey(wide, 'approval-required', shape.key, explicit))!
          const withoutHold = outcomes.get(stateKey(wide, undefined, shape.key, explicit))!
          if (withoutHold === null) expect(withHold, `Adding paired hold under ${wide} must not admit`).toBeNull()
          else if (withHold !== null) expect(rank(withHold)).toBeLessThanOrEqual(rank(withoutHold))
        }
      }
    }
  })

  it('proves safety, completeness, monotonicity, and role-cap agreement exhaustively for DelegationService across all 3,400 states (including held hosts)', async () => {
    const h = await delegationHarness()
    const internal = h.service as unknown as DelegationPermissionInternal
    const outcomes = new Map<string, AgentRuntimeMode | null>()
    const stateKey = (configured: AgentRuntimeMode | undefined, callerMode: AgentRuntimeMode, hold: HostCeilingHold | undefined, shapeKey: string, explicit: AgentRuntimeMode | undefined) =>
      `${configured ?? 'unset'}|${callerMode}|${hold ?? 'none'}|${shapeKey}|${explicit ?? 'default'}`

    let checked = 0
    for (const configured of CONFIGURED_MODES) {
      h.setConfigured(configured)
      for (const callerMode of RUNTIME_MODE_ORDER) {
        h.setCallerMode(callerMode)
        for (const hold of [undefined, 'not-told'] as const) {
          h.setHostHold(hold)
          const effectiveRank = Math.min(rank(hold ? 'approval-required' : configured ?? 'approval-required'), rank(callerMode))
          for (const shape of MODEL_MODE_SHAPES) {
            const model = modelWith(shape.runtimeModes)
            const bestAllowed = shape.offered.filter(mode => rank(mode) <= effectiveRank).at(-1) ?? null
            for (const explicit of EXPLICIT_MODES) {
              checked++
              const outcome = runPermissionCheck(
                () => internal.permission(model, h.parent, [model], explicit),
                result => {
                  if (!result.runtimeMode || result.providerMode !== undefined) {
                    throw new Error(`Expected runtime permission, got ${JSON.stringify(result)}`)
                  }
                  return result.runtimeMode
                },
              )
              const admitted = outcome.kind === 'admitted' ? outcome.mode : null
              outcomes.set(stateKey(configured, callerMode, hold, shape.key, explicit), admitted)

              const expected = expectedPermissionOutcome(shape, effectiveRank, explicit)

              expect(outcome, `Delegation state ${stateKey(configured, callerMode, hold, shape.key, explicit)}`).toEqual(expected)
              if (admitted !== null) {
                expect(shape.offered).toContain(admitted)
                expect(rank(admitted)).toBeLessThanOrEqual(effectiveRank)
              }
            }

            // Role capping (`heldToCeiling`) must return undefined when no mode fits (including empty/omitted runtimeModes),
            // and agree with the effective ceiling for every offered role permission (`fitRuntimeMode`).
            const wantedModes = shape.offered.length > 0 ? shape.offered : RUNTIME_MODE_ORDER
            for (const wanted of wantedModes) {
              const held = internal.heldToCeiling(wanted, model, h.parent, [model])
              if (bestAllowed === null) {
                expect(held, `heldToCeiling must return undefined when no mode fits (${configured ?? 'unset'}|${callerMode}|${hold ?? 'none'}|${shape.key}|${wanted})`).toBeUndefined()
              } else {
                expect(held).toBeDefined()
                expect(rank(held!.mode)).toBeLessThanOrEqual(Math.min(rank(wanted), effectiveRank))
                expect(internal.permission(model, h.parent, [model], held!.mode)).toEqual({ runtimeMode: held!.mode })
              }
            }
          }
        }
      }
    }
    expect(checked).toBe(3400)

    // Monotonicity across configured default, caller permission narrowing, and adding a held-host ceiling.
    for (const shape of MODEL_MODE_SHAPES) {
      for (const explicit of EXPLICIT_MODES) {
        for (const wideDefault of RUNTIME_MODE_ORDER) {
          for (const narrowDefault of RUNTIME_MODE_ORDER) {
            if (rank(narrowDefault) > rank(wideDefault)) continue
            for (const wideCaller of RUNTIME_MODE_ORDER) {
              for (const narrowCaller of RUNTIME_MODE_ORDER) {
                if (rank(narrowCaller) > rank(wideCaller)) continue
                for (const hold of [undefined, 'not-told'] as const) {
                  const a = outcomes.get(stateKey(narrowDefault, narrowCaller, hold, shape.key, explicit))!
                  const b = outcomes.get(stateKey(wideDefault, wideCaller, hold, shape.key, explicit))!
                  if (b === null) expect(a).toBeNull()
                  else if (a !== null) expect(rank(a)).toBeLessThanOrEqual(rank(b))
                }
              }
            }
          }
          for (const callerMode of RUNTIME_MODE_ORDER) {
            const withHold = outcomes.get(stateKey(wideDefault, callerMode, 'not-told', shape.key, explicit))!
            const withoutHold = outcomes.get(stateKey(wideDefault, callerMode, undefined, shape.key, explicit))!
            if (withoutHold === null) expect(withHold).toBeNull()
            else if (withHold !== null) expect(rank(withHold)).toBeLessThanOrEqual(rank(withoutHold))
          }
        }
      }
    }
  })

  it('refuses starting a Hermes (full-access-only) worker from Watcher when newThreadRuntimeMode is approval-required', async () => {
    const hermes = modelWith(HERMES_RUNTIME_MODES)
    const h = watcherHarness({ newThreadRuntimeMode: 'approval-required', models: [hermes] })

    const listed = await h.service.invoke(h.watcherId, 'list_projects', { includeModels: true }) as {
      status: string
      workersByHost?: readonly { hostId: string; workers: readonly { modelId: string; defaultPermission: unknown; permissionComparable: boolean }[] }[]
    }
    expect(listed.status).toBe('ok')
    expect(listed.workersByHost?.[0]?.workers.find(item => item.modelId === hermes.id)).toMatchObject({
      defaultPermission: null, permissionComparable: false,
    })

    for (const permission of [undefined, { kind: 'runtime' as const, mode: 'full-access' as const }]) {
      const refused = await h.service.invoke(h.watcherId, 'start_thread', {
        requestId: h.requestId, retryKey: randomUUID(),
        project: { hostId: HOST, projectId: 'project' }, modelId: hermes.id,
        title: 'Hermes worker', workingCopy: { kind: 'new-worktree' }, firstPrompt: 'Run task.',
        ...(permission ? { permission } : {}),
      })
      expect(refused).toMatchObject({ status: 'refused', code: 'PERMISSION_TOO_WIDE' })
    }
    expect(h.commands).toEqual([])

    // Widening the user's new-thread default to full-access makes Hermes comparable and startable.
    h.setConfigured('full-access')
    const listedWide = await h.service.invoke(h.watcherId, 'list_projects', { includeModels: true }) as {
      status: string
      workersByHost?: readonly { hostId: string; workers: readonly { modelId: string; defaultPermission: unknown; permissionComparable: boolean }[] }[]
    }
    expect(listedWide.status).toBe('ok')
    expect(listedWide.workersByHost?.[0]?.workers.find(item => item.modelId === hermes.id)).toMatchObject({
      defaultPermission: { kind: 'runtime', mode: 'full-access' }, permissionComparable: true,
    })
  })

  it('keeps paired-host refusal monotonic when newThreadRuntimeMode tightens from full-access to approval-required', async () => {
    const remoteModel = modelWith(['auto', 'full-access'], { id: 'codex:no-ask', provider: 'Codex', providerId: 'codex' })
    const remoteSnapshot: AgentHostSnapshot = {
      ...EMPTY_AGENT_HOST,
      hostId: REMOTE,
      connected: true,
      capabilities: { ...EMPTY_AGENT_HOST.capabilities, threads: true, submit: true, reconcile: true, observe: true },
      models: [remoteModel],
      projects: [{ id: 'remote-project', title: 'Remote', path: '/srv/remote' }],
      threads: [],
    }
    const remoteControl = vi.fn()
    const remote: WatcherRemoteHosts = {
      hosts: () => [{
        hostId: REMOTE, name: 'forge', connected: true, reads: true, control: true,
        standingWatch: true, workSettled: true, outcomes: true,
        permissionCeiling: 'approval-required',
      }],
      snapshot: hostId => hostId === REMOTE ? remoteSnapshot : undefined,
      control: remoteControl,
      read: async () => ({ status: 'refused', code: 'PROVIDER_UNAVAILABLE', message: 'unused', retryable: false }),
      subscribe: () => () => undefined,
    }
    const h = watcherHarness({ newThreadRuntimeMode: 'full-access', remote })

    for (const defaultMode of ['full-access', 'auto-accept-edits', 'approval-required'] as const) {
      h.setConfigured(defaultMode)
      const listed = await h.service.invoke(h.watcherId, 'list_projects', { hostId: REMOTE, includeModels: true }) as {
        status: string
        workersByHost?: readonly { hostId: string; workers: readonly { modelId: string; defaultPermission: unknown; permissionComparable: boolean }[] }[]
      }
      expect(listed.status).toBe('ok')
      expect(listed.workersByHost?.[0]?.workers.find(item => item.modelId === remoteModel.id)).toMatchObject({
        defaultPermission: null, permissionComparable: false,
      })
      const refused = await h.service.invoke(h.watcherId, 'start_thread', {
        requestId: h.requestId, retryKey: randomUUID(),
        project: { hostId: REMOTE, projectId: 'remote-project' }, modelId: remoteModel.id,
        title: 'Remote worker', workingCopy: { kind: 'new-worktree' }, firstPrompt: 'Run task.',
      })
      expect(refused, `Under newThreadRuntimeMode=${defaultMode}`).toMatchObject({
        status: 'refused',
        code: 'PERMISSION_TOO_WIDE',
        message: expect.stringContaining('Choose a model that offers Ask for approval'),
      })
      if (defaultMode !== 'full-access') {
        expect(refused).toMatchObject({ message: expect.stringContaining('Both your new-thread default and that host') })
      }
    }
    expect(remoteControl).not.toHaveBeenCalled()
  })

  it('refuses delegating to Hermes (full-access-only) when ceiling is narrower, including via worker roles and held host ceilings', async () => {
    const roles: WorkerRoleChoices = {
      building: { modelId: 'hermes:model', reasoningEffort: null, speed: null, runtimeMode: 'full-access' },
    }
    const h = await delegationHarness({
      configured: 'approval-required',
      callerMode: 'approval-required',
      serviceOptions: { roles: () => roles },
    })

    // Explicit delegate to Hermes is refused with recovery advice.
    expect(await h.service.delegate('parent', {
      work: 'building', brief: 'Build it.', provider: 'hermes', model: 'hermes:model', permission: 'full-access', wait_seconds: 0,
    })).toMatchObject({
      status: 'refused',
      code: 'PERMISSION_TOO_WIDE',
      message: expect.stringContaining('Choose another model'),
    })

    // Role-based delegate (permission omitted) to Hermes is also refused.
    expect(await h.service.delegate('parent', {
      work: 'building', brief: 'Build it.', wait_seconds: 0,
    })).toMatchObject({ status: 'refused', code: 'PERMISSION_TOO_WIDE' })

    // `read_delegation` does not advertise `permission: 'full-access'` for Hermes while ceiling is narrower.
    const listed = await h.service.read('parent', {}) as { status: string; roles?: readonly { work: string; permission?: string }[] }
    expect(listed.status).toBe('ok')
    expect(listed.roles?.find(item => item.work === 'building')?.permission).toBeUndefined()
    expect(h.commands).toEqual([])

    // Headless host with held ceiling (`not-told`) refuses Hermes and names the host hold even when caller is also approval-required.
    const held = await delegationHarness({
      configured: 'full-access',
      callerMode: 'approval-required',
      serviceOptions: { newThreadCeiling: () => ({ mode: 'approval-required', held: 'not-told' }) },
    })
    expect(await held.service.delegate('parent', {
      work: 'building', brief: 'Build it.', provider: 'hermes', model: 'hermes:model', permission: 'full-access', wait_seconds: 0,
    })).toMatchObject({
      status: 'refused',
      code: 'PERMISSION_TOO_WIDE',
      message: expect.stringContaining(HOST_CEILING_HOLD_WORDS['not-told']),
    })
    expect(held.commands).toEqual([])

    // Widening both caller and default to full-access admits Hermes.
    h.setConfigured('full-access')
    h.setCallerMode('full-access')
    const started = await h.service.delegate('parent', {
      work: 'building', brief: 'Build it.', wait_seconds: 0,
    }) as { status: string; delegation?: { thread: string } }
    expect(started).toMatchObject({ status: 'ok' })
    const created = h.commands.find(command => command.type === 'create-thread')
    expect(created).toMatchObject({ type: 'create-thread', modelId: 'hermes:model', runtimeMode: 'full-access' })

    // If the ceiling narrows afterward, a follow-up send to that Hermes thread reports "Nothing was sent." (not "Nothing was started.").
    const childId = started.delegation!.thread
    h.snapshot.threads.push({
      id: childId, projectId: 'project', providerId: 'hermes', title: 'Building', modelId: 'hermes:model',
      status: 'idle', runtimeMode: 'full-access', messages: [], requests: [],
    })
    h.setConfigured('approval-required')
    expect(await h.service.delegate('parent', {
      work: 'building', thread: childId, brief: 'Follow up.', wait_seconds: 0,
    })).toMatchObject({
      status: 'refused',
      code: 'PERMISSION_TOO_WIDE',
      message: expect.stringContaining('Nothing was sent.'),
    })
  })
})
