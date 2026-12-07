import { WIDGET_STATE } from '../../shared/channels'
import type { WidgetSnapshot } from '../../shared/dictation'
import type { TrayState } from '../tray/trayController'
import type { RendererRole } from '../security'

export interface NativeDictationLifecycleDependencies {
  readonly delivery: {
    sendToWidget(channel: string, payload: unknown, reveal: boolean): Promise<boolean>
  }
  readonly getTrayState: () => TrayState
  readonly updateTray: (state: TrayState) => void
  /** Claims or releases Escape for the state, and answers whether Escape is held to cancel it. */
  readonly syncEscape: (state: NativeWidgetState) => boolean
  readonly showWidgetWhenIdle: () => boolean
  /**
   * While true (during launch before `showMain()` finishes), idle snapshots do not
   * trigger floating-widget creation ahead of the main window (#995). Active dictation
   * snapshots are never deferred so a startup hotkey still reaches the widget immediately.
   */
  readonly deferIdleDelivery?: () => boolean
  /**
   * The widget's presentation from main's current settings. When given it
   * replaces the presentation a renderer publication carries, so a theme saved
   * mid-session cannot be undone by a publication built from older settings.
   */
  readonly presentation?: () => WidgetPresentationFields
  readonly publishShellState?: (state: WidgetSnapshot) => void
  readonly log: (code: NativeDictationLifecycleDiagnostic) => void
}

/** What main's native side reads from a snapshot; `kept` lets a hold shortcut leave a kept recording alone. */
export type NativeWidgetState = Pick<WidgetSnapshot, 'status' | 'cancellable'> & { readonly kept?: boolean | undefined }

export type WidgetPresentationFields = Pick<WidgetSnapshot, 'theme' | 'palette' | 'reducedMotion'>

export type NativeDictationLifecycleDiagnostic =
  | 'native-widget-state-delivery-failed'

/**
 * Owns native state derived from renderer dictation publications. This seam lets
 * native controls fail closed when the main renderer disappears mid-session.
 */
export class NativeDictationLifecycle {
  private lastSnapshot: WidgetSnapshot | null = null

  constructor(private readonly dependencies: NativeDictationLifecycleDependencies) {}

  publish(state: WidgetSnapshot): Promise<boolean> {
    const presented = this.present(state)
    this.lastSnapshot = presented
    this.dependencies.publishShellState?.(presented)
    const escapeClaimed = this.updateNativeState(presented)
    // Only main knows whether it holds Escape, so whatever the renderer sent is replaced.
    return this.deliver({ ...presented, escapeClaimed: escapeClaimed ? true : undefined })
  }

  /**
   * Re-deliver the current active snapshot with fresh presentation after a
   * settings change. Idle is re-seeded by its own publication; with no active
   * session there is nothing to repaint, so this returns false.
   */
  repaint(): Promise<boolean> {
    const previous = this.lastSnapshot
    if (previous === null || previous.status === 'idle') return Promise.resolve(false)
    return this.publish(previous)
  }

  /** Whether the last published dictation snapshot left the session idle. */
  isIdle(): boolean {
    return this.lastSnapshot === null || this.lastSnapshot.status === 'idle'
  }

  /**
   * Publishes an idle seed snapshot only while no active dictation is under way,
   * so startup seeding after `showMain()` cannot overwrite a recording started
   * while the widget was still loading (#995).
   */
  publishIdle(state: Extract<WidgetSnapshot, { status: 'idle' }>): Promise<boolean> {
    if (!this.isIdle()) return Promise.resolve(false)
    return this.publish(state)
  }

  rendererProcessGone(kind: RendererRole): void {
    if (kind !== 'main') return

    const previous = this.lastSnapshot
    if (previous === null) {
      this.updateNativeState({ status: 'idle', cancellable: false })
      return
    }

    const idle: WidgetSnapshot = this.present({
      status: 'idle',
      theme: previous.theme,
      palette: previous.palette,
      reducedMotion: previous.reducedMotion,
      shortcut: previous.shortcut,
      cancellable: false,
    })
    this.lastSnapshot = idle
    this.dependencies.publishShellState?.(idle)
    this.updateNativeState(idle)
    void this.deliver(idle)
  }

  private present(state: WidgetSnapshot): WidgetSnapshot {
    const presentation = this.dependencies.presentation?.()
    return presentation === undefined ? state : { ...state, ...presentation }
  }

  private updateNativeState(
    state: NativeWidgetState,
  ): boolean {
    const currentTrayState = this.dependencies.getTrayState()
    this.dependencies.updateTray({
      ...currentTrayState,
      dictating: state.status === 'listening',
    })
    return this.dependencies.syncEscape(state)
  }

  private async deliver(state: WidgetSnapshot): Promise<boolean> {
    const idle = state.status === 'idle'
    if (idle && this.dependencies.deferIdleDelivery?.() === true) return true
    // Active states always reveal the capsule; the idle resting sliver is
    // revealed only while the idle-visibility setting is on.
    const reveal = !idle || this.dependencies.showWidgetWhenIdle()
    const delivered = await this.dependencies.delivery.sendToWidget(
      WIDGET_STATE,
      state,
      reveal,
    )
    if (!delivered) this.dependencies.log('native-widget-state-delivery-failed')
    return delivered
  }
}
