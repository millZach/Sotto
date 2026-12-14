import React, { useId, useRef, useState, type ReactNode } from 'react'
import { Globe, Info } from 'lucide-react'
import { Trans, useLingui } from '@lingui/react/macro'
import type { DesktopConnectStatus } from '../../../../shared/connect'
import { relayOrigin, SOTTO_CONNECT_RELAY } from '../../../../shared/relayAddress'
import { CONNECT_RELAY_ADDRESS_MAX_LENGTH, type SettingsPatch } from '../../../../shared/settings'
import { isCompositionKey } from '../../agents/composerKeys'
import { Button } from '../../components/Button'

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

function useRelayWords(status: DesktopConnectStatus, address: string): string {
  const { t } = useLingui()
  const host = (address || SOTTO_CONNECT_RELAY).replace(/^https:\/\//u, '')
  switch (status.state) {
    case 'off': return t`Sotto Connect is off.`
    case 'connecting': return t`Connecting to the Connect relay at ${host}…`
    case 'attached': return address
      ? t`Connected to your relay. Nothing passes through it until a phone connects.`
      : t`Connected to Sotto’s relay. Nothing passes through it until a phone connects.`
    case 'retrying': return t`Can’t reach the Connect relay at ${host}. Sotto will try again in a minute or less.`
    case 'failed': return status.reason === 'invalid-address'
      ? t`Sotto Connect couldn’t start. Enter the https:// address of your Connect relay or use Sotto’s relay.`
      : t`Sotto Connect couldn’t start. Your phones are still paired. Turn this off and back on to try again.`
    case 'refused':
      switch (status.reason) {
        case 'relay-off': return t`The Connect relay is switched off. Sotto will try again.`
        case 'too-many-attaches': return t`Too many computers tried to connect at once. Sotto will try again.`
        case 'too-many-relays': return t`Too many computers are using the Connect relay from this network. Sotto will try again.`
        case 'over-budget': return t`The Connect relay has reached its daily data limit. Try again tomorrow.`
        case 'relay-full': return t`The Connect relay is full. Sotto will try again.`
        case 'no-computer': return t`The Connect relay couldn’t find this computer. Sotto will try again.`
        case 'not-admitted': return t`This computer didn’t let the phone connect in time. Try again on the phone.`
        case 'closed-by-computer': return t`This computer closed the phone’s connection. Try again on the phone.`
        case 'idle': return t`The Connect relay closed an idle connection. Sotto will try again.`
        case 'too-much-data': return t`This connection reached the Connect relay’s data limit. Sotto will try again.`
        case 'not-proven': return t`The Connect relay couldn’t verify this computer. Check the Relay address.`
        case 'replaced': return t`Another connection took this computer’s place on the Connect relay. Turn this off and back on to reconnect.`
        case 'malformed': return t`The Connect relay couldn’t read a message from Sotto. Check the Relay address.`
        case 'record-too-large': return t`A message was too large for the Connect relay. Sotto will reconnect.`
        case 'computer-gone': return t`This computer lost its connection to the Connect relay. Sotto will try again.`
      }
  }
}

function RelayAddress({ address, onSave }: { address: string; onSave: (address: string) => Promise<boolean> }): ReactNode {
  const { t } = useLingui()
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState<'invalid' | 'save' | null>(null)
  const errorId = useId()
  const edit = useRef<HTMLButtonElement>(null)
  const finish = (): void => {
    setDraft(null)
    setError(null)
    requestAnimationFrame(() => { if (document.activeElement === document.body) edit.current?.focus() })
  }
  const save = async (value: string | null): Promise<void> => {
    const origin = value === null ? '' : relayOrigin(value.trim())
    if (origin === null) { setError('invalid'); return }
    if (await onSave(origin).catch(() => false)) finish()
    else setError('save')
  }
  return <>
    {draft === null ? <div className="connect-address">
      <span>{t`Relay address`}</span>
      <span>{!address && <>{t`Sotto’s relay`} </>}<span className="phones-mono">{address || new URL(SOTTO_CONNECT_RELAY).host}</span></span>
      {address && <Button variant="ghost" onClick={() => void save(null)}>{t`Use Sotto’s relay`}</Button>}
      <Button ref={edit} variant="ghost" onClick={() => { setDraft(address || 'https://'); setError(null) }}>{address ? t`Change` : t`Use my own`}</Button>
    </div> : <>
      <form className="connect-address" onSubmit={event => { event.preventDefault(); void save(draft) }}
        onKeyDown={event => {
          if (isCompositionKey(event.nativeEvent)) { event.stopPropagation(); return }
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish() }
        }}>
        <input className="tt-input phones-mono" autoFocus aria-label={t`Relay address`} spellCheck={false} maxLength={CONNECT_RELAY_ADDRESS_MAX_LENGTH}
          value={draft} aria-invalid={!!error} aria-describedby={error ? errorId : undefined}
          onChange={event => { setDraft(event.target.value); setError(null) }} />
        <Button type="submit">{t`Save`}</Button>
        <Button variant="ghost" onClick={finish}>{t`Cancel`}</Button>
      </form>
      <p className="tt-paragraph"><Trans>The https:// address of the Connect relay deployed to your own Cloudflare account.</Trans></p>
    </>}
    {error && <p className="tt-paragraph" id={errorId} role="alert">{error === 'invalid'
      ? t`That isn’t an https:// address for a Connect relay. Nothing was changed. Enter the address your relay answers at, such as https://connect.example.com.`
      : t`The Relay address couldn’t be saved. Nothing was changed. Try again.`}</p>}
    {address && draft === null && <div className="connect-note"><Info size={15} aria-hidden="true" />
      <p className="tt-paragraph"><Trans>Pushed alerts still go through Sotto’s relay, because only it can send through Apple. They are sealed, so it cannot read them. Phones paired before the change need a new Connect link.</Trans></p>
    </div>}
  </>
}

export function ConnectCard({ enabled, address, status, disabled, onUpdateSettings }: {
  enabled: boolean; address: string; status: DesktopConnectStatus; disabled: boolean
  onUpdateSettings: (patch: SettingsPatch) => Promise<boolean>
}): ReactNode {
  const { t } = useLingui()
  const words = useRelayWords(status, address)
  const [failed, setFailed] = useState(false)
  return <div className="connect-way">
    <h4><Globe size={18} aria-hidden="true" /><span>{t`From anywhere`}</span>
      <PhoneSwitch setting="sotto-connect" label={t`Reach this computer from anywhere`} checked={enabled} disabled={disabled}
        onChange={connectEnabled => void onUpdateSettings({ connectEnabled }).catch(() => false).then(saved => setFailed(!saved))} />
    </h4>
    <p className="tt-paragraph"><Trans>Paired phones reach this computer through Sotto Connect when your tailnet doesn’t answer, with Tailscale off or on another network. The Connect relay passes along sealed data it cannot read. It sees your IP addresses and when phones connect.</Trans></p>
    {failed && <p className="tt-paragraph" role="alert">{t`Sotto Connect couldn’t be saved. Nothing was changed. Try again.`}</p>}
    {enabled && <>
      <p className="connect-status tt-paragraph" role="status" data-state={status.state}>{words}</p>
      <RelayAddress address={address} onSave={connectRelayAddress => onUpdateSettings({ connectRelayAddress })} />
      <p className="tt-paragraph"><Trans>While this is on, turning off Let phones connect does not stop paired phones.</Trans></p>
    </>}
  </div>
}
