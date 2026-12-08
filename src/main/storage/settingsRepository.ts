import { DEFAULT_SETTINGS, parseSettings, type AppSettings } from '../../shared/settings'
import type { OmarchyTheme } from '../../shared/themes/omarchy'
import type { RecoveryNotice } from '../../shared/recoveryNotice'
import { AtomicJsonStore } from './atomicJsonStore'
import { parseHostEntityKey } from '../../shared/clientIdentity'
import { WORKER_KINDS } from '../../shared/workerRoles'

export interface SettingsRepositoryOptions {
  /**
   * The Owl list's answer for worker roles (#1041), read once at start. Off, the saved rows stay as they are: a save or a
   * reset keeps them, and a patch that would change them is refused. Absent keeps today's behaviour, as in tests.
   */
  workerRolesEnabled?: boolean
  /** The Owl list's answer for Dynamic threads (ADR-0191), read once at start. Off, its limits stay as saved, as worker roles do. */
  dynamicThreadsEnabled?: boolean
  /** The Owl list's answer for model routing (ADR-0207), read once at start. Off, its settings stay as saved. */
  modelRouterEnabled?: boolean
  /** Worker counts and this machine's ceiling survive saves and resets while the swarm switch is off. */
  workerSwarmsEnabled?: boolean
  /** The Owl list's answer for extra and hold dictation shortcuts, read once at start. Off, a save or a reset keeps the saved lists. */
  dictationHoldShortcutsEnabled?: boolean
  /** The Owl list's answer for the interface language (ADR-0123), read once at start. Off, a save, a patch or a reset keeps the saved choice. */
  interfaceLanguageEnabled?: boolean
  now?: () => number
  store?: AtomicJsonStore<AppSettings>
  onRecovery?: (notice: RecoveryNotice) => void
  /** Platform defaults; omitting them keeps the Windows row. */
  defaults?: AppSettings
  /** Present only on Linux. The palette is projected into reads, never persisted. */
  omarchyTheme?: () => OmarchyTheme | null
  /** Present only on Linux. Whether the shell pill replaces the floating widget, projected into reads, never persisted. */
  shellPillInUse?: () => boolean
}

export class SettingsRepository {
  private readonly store: AtomicJsonStore<AppSettings>
  private readonly defaults: AppSettings
  private readonly omarchyTheme: (() => OmarchyTheme | null) | undefined
  private readonly shellPillInUse: (() => boolean) | undefined
  private readonly workerRolesEnabled: boolean
  private readonly dynamicThreadsEnabled: boolean
  private readonly modelRouterEnabled: boolean
  private readonly workerSwarmsEnabled: boolean
  private readonly dictationHoldShortcutsEnabled: boolean
  private readonly interfaceLanguageEnabled: boolean
  private mutationTail: Promise<void> = Promise.resolve()

  constructor(filePath: string, options: SettingsRepositoryOptions = {}) {
    this.workerRolesEnabled = options.workerRolesEnabled ?? true
    this.dynamicThreadsEnabled = options.dynamicThreadsEnabled ?? true
    this.modelRouterEnabled = options.modelRouterEnabled ?? true
    this.workerSwarmsEnabled = options.workerSwarmsEnabled ?? true
    this.dictationHoldShortcutsEnabled = options.dictationHoldShortcutsEnabled ?? true
    this.interfaceLanguageEnabled = options.interfaceLanguageEnabled ?? true
    this.omarchyTheme = options.omarchyTheme
    this.shellPillInUse = options.shellPillInUse
    this.defaults = options.defaults ?? DEFAULT_SETTINGS
    this.store =
      options.store ??
      new AtomicJsonStore(
        filePath,
        (input) => this.parse(input),
        () => this.parse(this.defaults),
        options.now ?? Date.now,
        undefined,
        () => options.onRecovery?.({ code: 'SETTINGS_RECOVERED' }),
      )
  }

  async get(): Promise<AppSettings> {
    await this.mutationTail
    return this.present(await this.readSettings())
  }

  async save(input: unknown): Promise<AppSettings> {
    const parsed = this.parse(input)
    return this.enqueueMutation(async () => {
      const settings = await this.keepHeld(parsed)
      await this.writeSettings(settings)
      return this.present(settings)
    })
  }

  async update(patch: Partial<AppSettings>): Promise<AppSettings> {
    const patchSnapshot = { ...patch }
    return this.enqueueMutation(async () => {
      const current = await this.readSettings()
      if (!this.workerRolesEnabled && patchSnapshot.workerRoles !== undefined && JSON.stringify(patchSnapshot.workerRoles) !== JSON.stringify(current.workerRoles)) {
        throw new Error('Worker roles are available in Sotto Owl. Nothing was changed.')
      }
      if (!this.workerRolesEnabled) delete patchSnapshot.workerRoles
      if (!this.dynamicThreadsEnabled && patchSnapshot.dynamicThreads !== undefined && JSON.stringify(patchSnapshot.dynamicThreads) !== JSON.stringify(current.dynamicThreads)) {
        throw new Error('Dynamic threads are available in Sotto Owl. Nothing was changed.')
      }
      if (!this.dynamicThreadsEnabled) delete patchSnapshot.dynamicThreads
      if (!this.modelRouterEnabled && patchSnapshot.modelRouter !== undefined && JSON.stringify(patchSnapshot.modelRouter) !== JSON.stringify(current.modelRouter)) {
        throw new Error('Model routing is available in Sotto Owl. Nothing was changed.')
      }
      if (!this.modelRouterEnabled) delete patchSnapshot.modelRouter
      if (!this.workerSwarmsEnabled) {
        if (patchSnapshot.workerCeiling !== undefined && patchSnapshot.workerCeiling !== current.workerCeiling
          || patchSnapshot.workerMachineCeilings !== undefined && JSON.stringify(patchSnapshot.workerMachineCeilings) !== JSON.stringify(current.workerMachineCeilings)
          || WORKER_KINDS.some(role => patchSnapshot.workerRoles?.[role]?.workers !== undefined
            && JSON.stringify(patchSnapshot.workerRoles[role]!.workers) !== JSON.stringify(current.workerRoles[role]?.workers))) {
          throw new Error('Worker swarms are available in Sotto Owl. Nothing was changed.')
        }
      }
      if (!this.interfaceLanguageEnabled) delete patchSnapshot.interfaceLanguage
      const settings = this.keepSwarms(this.parse({ ...current, ...patchSnapshot }), current)
      await this.writeSettings(settings)
      return this.present(settings)
    })
  }

  async reset(): Promise<AppSettings> {
    const parsed = this.parse(this.defaults)
    return this.enqueueMutation(async () => {
      // The speech model stays chosen, as Settings promises: it is what is on this computer, not a preference.
      const settings = { ...(await this.keepHeld(parsed)), speechModel: (await this.readSettings()).speechModel }
      await this.writeSettings(settings)
      return this.present(settings)
    })
  }

  /** What a build without an Owl feature keeps as it was saved, whatever a whole save or a reset brings. */
  private async keepHeld(settings: AppSettings): Promise<AppSettings> {
    if (this.workerRolesEnabled && this.dynamicThreadsEnabled && this.modelRouterEnabled && this.workerSwarmsEnabled && this.dictationHoldShortcutsEnabled && this.interfaceLanguageEnabled) return settings
    const saved = await this.readSettings()
    return this.keepSwarms({ ...settings, ...(this.workerRolesEnabled ? {} : { workerRoles: saved.workerRoles }), ...(this.dynamicThreadsEnabled ? {} : { dynamicThreads: saved.dynamicThreads }), ...(this.modelRouterEnabled ? {} : { modelRouter: saved.modelRouter }),
      ...(this.dictationHoldShortcutsEnabled ? {} : { hotkeyStandby: saved.hotkeyStandby, pressShortcuts: saved.pressShortcuts, holdShortcuts: saved.holdShortcuts }),
      ...(this.interfaceLanguageEnabled ? {} : { interfaceLanguage: saved.interfaceLanguage }) }, saved)
  }

  private keepSwarms(settings: AppSettings, saved: AppSettings): AppSettings {
    if (this.workerSwarmsEnabled) return settings
    const workerRoles = { ...settings.workerRoles }
    for (const role of WORKER_KINDS) {
      const kept = saved.workerRoles[role], next = workerRoles[role]
      if (kept?.workers) workerRoles[role] = { ...(next ?? kept), workers: kept.workers }
      else if (next?.workers) {
        const { workers: _workers, ...row } = next
        void _workers
        workerRoles[role] = row
      }
    }
    return { ...settings, workerRoles, workerCeiling: saved.workerCeiling, workerMachineCeilings: saved.workerMachineCeilings }
  }

  async exists(): Promise<boolean> {
    await this.mutationTail
    return this.store.exists()
  }

  /**
   * Single-pass startup read and migration: strips retired keys and repairs former client-keyed local project
   * working-copy overrides, writing to disk only when an existing file actually changed (or after corrupt-file
   * recovery so returning profiles stay marked as existing). Files with a pending plaintext `llmApiKey` are left
   * untouched for `migrateDesktopKey()` to secure first.
   */
  migrateStartup(localHostId: string, onCanonicalWriteFailed?: () => void): Promise<AppSettings> {
    return this.enqueueMutation(async () => {
      const read = await this.store.readWithRaw()
      if (read.status === 'missing') return this.present(read.value)
      if (read.status === 'recovered') {
        try {
          await this.writeSettings(read.value)
        } catch {
          onCanonicalWriteFailed?.()
        }
        return this.present(read.value)
      }
      // Never rewrite a file while a legacy plaintext OpenRouter key is still pending vault migration.
      if (read.value.llmApiKey) return this.present(read.value)
      const migrated = this.migrateLocalWorkingCopyDefaults(read.value, localHostId)
      if (migrated.changed) {
        await this.writeSettings(migrated.settings)
        return this.present(migrated.settings)
      }
      const serialized = this.store.serialize(migrated.settings)
      if (!this.store.matchesFileContents(read.raw, serialized)) {
        try {
          await this.store.writeSerialized(serialized)
        } catch {
          onCanonicalWriteFailed?.()
        }
      }
      return this.present(migrated.settings)
    })
  }

  /** Repair the Settings row's former client-keyed local overrides before any thread reads them. */
  migrateProjectWorkingCopyDefaults(localHostId: string): Promise<void> {
    return this.enqueueMutation(async () => {
      const migrated = this.migrateLocalWorkingCopyDefaults(await this.readSettings(), localHostId)
      if (migrated.changed) await this.writeSettings(migrated.settings)
    })
  }

  private migrateLocalWorkingCopyDefaults(settings: AppSettings, localHostId: string): { settings: AppSettings; changed: boolean } {
    const defaults = { ...settings.projectThreadWorkingCopyDefaults }
    let changed = false
    for (const [id, value] of Object.entries(defaults)) {
      const key = parseHostEntityKey(id)
      if (!key || key.hostId !== localHostId) continue
      defaults[key.id] ??= value
      delete defaults[id]
      changed = true
    }
    return changed
      ? { settings: this.parse({ ...settings, projectThreadWorkingCopyDefaults: defaults }), changed: true }
      : { settings, changed: false }
  }

  private readSettings(): Promise<AppSettings> {
    return this.store.read()
  }

  private parse(input: unknown): AppSettings { return parseSettings(input, this.defaults, this.omarchyTheme !== undefined) }

  /** What callers see. Without the Owl feature only `hotkey` is registered, so it is never on standby; the saved value stays for Owl. */
  private present(settings: AppSettings): AppSettings {
    const projected = this.project(settings)
    return !this.dictationHoldShortcutsEnabled && projected.hotkeyStandby ? { ...projected, hotkeyStandby: false } : projected
  }

  private project(settings: AppSettings): AppSettings {
    if (!this.omarchyTheme && !this.shellPillInUse) return settings
    return {
      ...settings,
      ...(this.omarchyTheme ? { omarchyTheme: this.omarchyTheme() } : {}),
      ...(this.shellPillInUse ? { shellPillInUse: this.shellPillInUse() } : {}),
    }
  }
  private writeSettings(settings: AppSettings): Promise<void> {
    return this.store.writeSerialized(JSON.stringify(this.parse(settings), null, 2))
  }

  private enqueueMutation<Result>(mutation: () => Promise<Result>): Promise<Result> {
    const operation = this.mutationTail.then(mutation)
    this.mutationTail = operation.then(
      () => undefined,
      () => undefined,
    )
    return operation
  }
}
