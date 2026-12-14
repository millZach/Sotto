import React, { useEffect, useRef, useState, type ReactNode } from 'react'
import { Circle, CircleCheck, CircleX, Smartphone } from 'lucide-react'
import { Trans, useLingui } from '@lingui/react/macro'
import type { PairedPhone, PhonesState } from '../../../../shared/phones'
import type { SettingsPatch } from '../../../../shared/settings'
import type { TailscaleSummary } from '../../../../shared/hostDevices'
import { Button } from '../../components/Button'

/** Pieces of phone access that this computer's Phones page and a remote host's Phones dialog share (ADR-0033, ADR-0050). */

export type Step = 'ok' | 'failed' | 'waiting'

/** The same small On/Off switch as a computer in the list above. */
export function PhoneSwitch({ label, setting, checked, disabled, onChange }: {
  label: string; setting: string; checked: boolean; disabled: boolean; onChange: (on: boolean) => void
}): ReactNode {
  const { t } = useLingui()
  return <span className="hosts-switch">
    <span className="hosts-switch__state" aria-hidden="true">{checked ? t({ message: 'On', comment: 'A switch that is on.' }) : t({ message: 'Off', comment: 'A switch that is off.' })}</span>
    <button type="button" role="switch" aria-checked={checked} aria-label={label} data-setting={setting}
      className="tt-toggle tt-focusable hosts-switch__control" disabled={disabled} onClick={() => onChange(!checked)}>
      <span className="tt-toggle__track" aria-hidden="true"><span className="tt-toggle__thumb" /></span>
    </button>
  </span>
}

/**
 * Let phones connect, wherever its switch is shown (ADR-0200). Phones reach this computer over Tailscale, so a press
 * that would turn the switch on where Tailscale is not installed leaves it off and says so, rather than leaving it on
 * beside a step that failed. The press asks Tailscale first (`readTailscale`, or what the page already knows in
 * `tailscaleMissing`) and saves nothing when it is missing, so nothing is left on if the page closes meanwhile. Where
 * Tailscale could not be asked, the switch is saved on and phone access's own check turns it back off. A switch that
 * was already on when Tailscale went away is left alone: that is a failed step with Try again, and phone access comes
 * back with Tailscale.
 */
export function usePhoneAccessSwitch(phoneAccess: boolean, state: PhonesState | null, onUpdateSettings: (patch: SettingsPatch) => Promise<boolean>,
  options: { readonly tailscaleMissing?: boolean; readonly readTailscale?: (() => Promise<TailscaleSummary>) | undefined } = {}): {
  readonly turn: (enabled: boolean) => void
  /**
   * What the last press that turned the switch on met: `off` when it stayed or went back off because Tailscale is not
   * installed, `still-on` when it could not be turned back off.
   */
  readonly needsTailscale: 'off' | 'still-on' | null
  readonly saveFailed: boolean
} {
  const { tailscaleMissing = false, readTailscale } = options
  const [needsTailscale, setNeedsTailscale] = useState<'off' | 'still-on' | null>(null)
  const [saveFailed, setSaveFailed] = useState(false)
  /** True from a press that saved the switch on until phone access has checked Tailscale for it. */
  const pressed = useRef(false)
  /** The newest press, so an answer about Tailscale that arrives after a later press changes nothing. */
  const press = useRef(0)
  const update = useRef(onUpdateSettings)
  update.current = onUpdateSettings
  const save = (enabled: boolean): Promise<boolean> => update.current({ phoneAccess: enabled }).catch(() => false)
  const tailscale = state?.tailscale
  const found = tailscale?.status === 'ok'
  const missing = tailscale?.status === 'failed' && tailscale.reason === 'missing'
  useEffect(() => {
    if (!pressed.current || !phoneAccess) return
    if (found) { pressed.current = false; return }
    if (!missing) return
    pressed.current = false
    // It says the switch went back off only once it has.
    void save(false).then(saved => setNeedsTailscale(saved ? 'off' : 'still-on'))
  }, [found, missing, phoneAccess])
  // Once Tailscale is here, the sentence about it has nothing left to say.
  useEffect(() => { if (found) setNeedsTailscale(null) }, [found])
  useEffect(() => { if (!tailscaleMissing) setNeedsTailscale(current => current === 'off' ? null : current) }, [tailscaleMissing])
  const turn = (enabled: boolean): void => {
    const mine = ++press.current
    setSaveFailed(false)
    if (!enabled) { pressed.current = false; setNeedsTailscale(null); void save(false).then(saved => { if (mine === press.current) setSaveFailed(!saved) }); return }
    if (tailscaleMissing) { setNeedsTailscale('off'); return }
    setNeedsTailscale(null)
    void (async () => {
      const summary = readTailscale ? await readTailscale().catch(() => null) : null
      if (mine !== press.current) return
      if (summary?.state === 'missing') { setNeedsTailscale('off'); return }
      // Tailscale is there, or could not be asked: phone access checks it again itself.
      pressed.current = true
      const saved = await save(true)
      if (mine === press.current) setSaveFailed(!saved)
    })()
  }
  return { turn, needsTailscale, saveFailed }
}

/** "Sep 26", with the year when it is not this one. */
export function pairedOn(iso: string, now = new Date()): string {
  const date = new Date(iso)
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) })
}

export function countdown(expiresAt: string, now: number): { text: string; fraction: number } {
  const left = Math.max(0, Date.parse(expiresAt) - now)
  const seconds = Math.ceil(left / 1000)
  return { text: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`, fraction: Math.min(1, left / 300_000) }
}

export function StepMark({ step }: { readonly step: Step }): ReactNode {
  const { t } = useLingui()
  const label = step === 'ok'
    ? t({ message: 'Done', comment: 'A setup step that has finished.' })
    : step === 'failed' ? t({ message: 'Failed', comment: 'A setup step that failed.' }) : t({ message: 'Not yet', comment: 'A setup step still to come.' })
  return <span className="phones-step__mark" role="img" aria-label={label}>
    {step === 'ok' ? <CircleCheck size={22} strokeWidth={1.7} aria-hidden="true" /> : step === 'failed' ? <CircleX size={22} strokeWidth={1.7} aria-hidden="true" /> : <Circle size={22} strokeWidth={1.7} aria-hidden="true" />}
  </span>
}

/**
 * A paired phone: when it paired, whether it is connected, what it may do, and Remove. Pairing let it answer, so Remove is
 * the only control: there is no switch for answers (ADR-0033).
 */
export function PhoneRow({ phone, onRemove, disabled = false }: {
  readonly phone: PairedPhone; readonly onRemove: () => void
  /** Shown as it was last read, from a host that cannot be reached now. */
  readonly disabled?: boolean
}): ReactNode {
  const { t } = useLingui()
  const name = phone.name, paired = pairedOn(phone.pairedAt)
  return <section className="hosts-row" aria-label={phone.name}>
    <span className="hosts-row__icon" aria-hidden="true"><Smartphone size={18} /></span>
    <div className="hosts-row__info">
      <h4>{phone.name}</h4>
      <p className="hosts-row__meta"><Trans>Paired {paired}</Trans> · <span data-phase={phone.connected ? 'connected' : 'disconnected'}>{phone.connected ? t({ message: 'Connected', comment: 'A provider on a host, or a host: connected and ready.' }) : t`Not connected`}</span></p>
      <p className="phones-grant tt-paragraph">{phone.canAnswer ? t`Reads and replies. Can answer questions and permissions.` : t`Reads and replies. Can’t answer questions or permissions.`}</p>
    </div>
    <div className="hosts-row__actions">
      <Button variant="danger" aria-label={t`Remove ${name}`} disabled={disabled} onClick={onRemove}>{t({ message: 'Remove', comment: 'Removes a paired phone.' })}</Button>
    </div>
  </section>
}
