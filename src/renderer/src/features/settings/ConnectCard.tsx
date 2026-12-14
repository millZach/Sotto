import React, { useId, useRef, useState, type ReactNode } from 'react'
import { Check, Globe, Info, Network } from 'lucide-react'
import { Trans, useLingui } from '@lingui/react/macro'
import type { DesktopConnectStatus } from '../../../../shared/connect'
import { relayOrigin, SOTTO_CONNECT_RELAY } from '../../../../shared/relayAddress'
import { CONNECT_RELAY_ADDRESS_MAX_LENGTH } from '../../../../shared/settings'
import { isCompositionKey } from '../../agents/composerKeys'
import { Button } from '../../components/Button'
import { PhoneSwitch } from './phoneParts'

function relayHost(address: string): string {
  return address.replace(/^https:\/\//u, '')
}

function useRelayWords(status: DesktopConnectStatus, address: string): string {
  const { t } = useLingui()
  const host = relayHost(address || SOTTO_CONNECT_RELAY)
  switch (status.state) {
    case 'off': return t`Sotto Connect is off.`
    case 'connecting': return t`Connecting to the Connect relay at ${host}…`
    case 'attached': return address
      ? t`Connected to your relay. Nothing passes through it until a phone connects.`
      : t`Connected to Sotto’s relay. Nothing passes through it until a phone connects.`
    case 'retrying': return t`Can’t reach the Connect relay at ${host}. Phones use your tailnet until it answers. Sotto will try again in a minute or less.`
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

function RelayAddress({ address, disabled, onSave }: { address: string; disabled: boolean; onSave: (address: string) => Promise<boolean> }): ReactNode {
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
      <span>{!address && <>{t`Sotto’s relay`} </>}<span className="phones-mono">{address || relayHost(SOTTO_CONNECT_RELAY)}</span></span>
      {address && <Button variant="ghost" disabled={disabled} onClick={() => void save(null)}>{t`Use Sotto’s relay`}</Button>}
      <Button ref={edit} variant="ghost" disabled={disabled} onClick={() => { setDraft(address || 'https://'); setError(null) }}>{address ? t`Change` : t`Use my own`}</Button>
    </div> : <>
      <form className="connect-address" onSubmit={event => { event.preventDefault(); void save(draft) }}
        onKeyDown={event => {
          if (isCompositionKey(event.nativeEvent)) { event.stopPropagation(); return }
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish() }
        }}>
        <input className="tt-input phones-mono" autoFocus disabled={disabled} aria-label={t`Relay address`} spellCheck={false} maxLength={CONNECT_RELAY_ADDRESS_MAX_LENGTH}
          value={draft} aria-invalid={!!error} aria-describedby={error ? errorId : undefined}
          onChange={event => { setDraft(event.target.value); setError(null) }} />
        <Button type="submit" disabled={disabled}>{t`Save`}</Button>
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

function useComputerName(hostName?: string): string {
  const { t } = useLingui()
  return hostName ?? t({ message: 'this computer', comment: 'Stands in for this computer\'s name, as in "Enter this computer" on a phone.' })
}

export function TailnetCard({ hostName, enabled, ready, servePort, disabled, onChange, errors, steps, connectEnabled }: {
  hostName?: string; enabled: boolean; ready: boolean; servePort: number; disabled: boolean
  onChange: (enabled: boolean) => void; errors?: ReactNode; steps: ReactNode; connectEnabled: boolean
}): ReactNode {
  const { t } = useLingui()
  const computer = useComputerName(hostName)
  return <div className="connect-way">
    <h4><Network size={18} aria-hidden="true" /><span>{t`On your tailnet`}</span>
      <PhoneSwitch setting="phone-access" label={hostName ? t`Let phones reach ${hostName}` : t`Let phones connect`} checked={enabled} disabled={disabled} onChange={onChange} />
    </h4>
    <p className="tt-paragraph"><Trans>Phones reach {computer} over your tailnet, through Tailscale Serve on port {servePort}. Only phones you pair can connect.</Trans></p>
    {errors}
    {ready ? <details><summary><Check size={15} aria-hidden="true" /><Trans>Ready on port {servePort}.</Trans></summary>{steps}</details> : steps}
    {connectEnabled && <p className="tt-paragraph"><Trans>Turning this off does not stop paired phones while Sotto Connect is on.</Trans></p>}
  </div>
}

export function ConnectCard({ hostName, enabled, address, status, disabled, onUpdateSettings }: {
  hostName?: string; enabled: boolean; address: string; status: DesktopConnectStatus; disabled: boolean
  onUpdateSettings: (patch: { connectEnabled: boolean } | { connectRelayAddress: string }) => Promise<boolean>
}): ReactNode {
  const { t } = useLingui()
  const computer = useComputerName(hostName)
  const words = useRelayWords(status, address)
  const [failed, setFailed] = useState(false)
  return <div className="connect-way">
    <h4><Globe size={18} aria-hidden="true" /><span>{t`From anywhere`}</span>
      <PhoneSwitch setting="sotto-connect" label={t`Reach ${computer} from anywhere`} checked={enabled} disabled={disabled}
        onChange={connectEnabled => void onUpdateSettings({ connectEnabled }).catch(() => false).then(saved => setFailed(!saved))} />
    </h4>
    <p className="tt-paragraph"><Trans>Paired phones reach {computer} through Sotto Connect when your tailnet doesn’t answer, with Tailscale off or on another network. The Connect relay passes along sealed data it cannot read. It sees your IP addresses and when phones connect.</Trans></p>
    {failed && <p className="tt-paragraph" role="alert">{t`Sotto Connect couldn’t be saved. Nothing was changed. Try again.`}</p>}
    {enabled && <>
      <p className="connect-status tt-paragraph" role="status" data-state={status.state}>{words}</p>
      <RelayAddress address={address} disabled={disabled} onSave={connectRelayAddress => onUpdateSettings({ connectRelayAddress })} />
      <p className="tt-paragraph">{hostName ? <Trans>While this is on, turning off Let phones reach {hostName} does not stop paired phones.</Trans>
        : <Trans>While this is on, turning off Let phones connect does not stop paired phones.</Trans>}</p>
    </>}
  </div>
}
