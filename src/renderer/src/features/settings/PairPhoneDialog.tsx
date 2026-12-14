import React, { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Check, Copy, Plus, RefreshCw, X } from 'lucide-react'
import { Trans, useLingui } from '@lingui/react/macro'
import type { DesktopConnectLink } from '../../../../shared/connect'
import type { PhonesBridge, PhonesState } from '../../../../shared/phones'
import { writeClipboard } from '../../agents/richActions'
import { Button } from '../../components/Button'
import { connectQr } from '../../../../shared/connectQr'
import { HostsModal } from './HostsModal'
import { countdown } from './phoneParts'

function ConnectQr({ link }: { link: string }): ReactNode {
  const { t } = useLingui()
  const { size, path } = useMemo(() => {
    const rows = connectQr(link)
    const path = rows.map((row, y) => row.map((bit, x) => bit ? `M${x} ${y}h1v1h-1z` : '').join('')).join('')
    return { size: rows.length + 8, path }
  }, [link])
  return <svg className="connect-qr" viewBox={`-4 -4 ${size} ${size}`} shapeRendering="crispEdges" role="img" aria-label={t`Connect link as a QR code`}>
    <path fill="currentColor" d={path} />
  </svg>
}

interface Pairing {
  link: DesktopConnectLink | null
  code: PhonesState['code']
}

/** A link's own code can only be redeemed inside the Connect handshake. */
export function PairPhone({ bridge, state, machine, connect, buttonRef, hostName, disabled }: {
  bridge: Pick<PhonesBridge, 'command' | 'connectLink'> | undefined; state: PhonesState | null; machine: string; connect: boolean
  buttonRef: RefObject<HTMLButtonElement | null>; hostName?: string; disabled?: boolean
}): ReactNode {
  const { t } = useLingui()
  const [pairing, setPairing] = useState<Pairing | null>(null)
  const errors = {
    'make-link': t`Sotto couldn’t make a Connect link. Nothing was paired. Check the relay status above and try again.`,
    'make-code': hostName ? t`Sotto couldn’t make a pairing code. Nothing was paired. Check Let phones reach ${hostName} and try again.`
      : t`Sotto couldn’t make a pairing code. Nothing was paired. Check Let phones connect and try again.`,
    'cancel-link': t`Sotto couldn’t cancel the Connect link. Make a new link to replace it or wait five minutes for it to expire.`,
    'cancel-code': t`Sotto couldn’t cancel the pairing code. Make a new code to replace it or wait five minutes for it to expire.`,
  }
  const [failure, setFailure] = useState<keyof typeof errors | null>(null)
  const [busy, setBusy] = useState(false)
  const before = useRef<PhonesState['phones']>([])
  const tailnet = state?.phase === 'on' && state.enabled
  const withLink = connect && !!bridge?.connectLink && state?.connectStatus?.state !== 'failed'
  const show = async (): Promise<void> => {
    if (!bridge || !state || busy) return
    before.current = state.phones
    setFailure(null)
    setBusy(true)
    try {
      const link = withLink ? await bridge.connectLink!('mint').catch(() => undefined) : null
      if (link === undefined || (link === null && !tailnet)) {
        setPairing(null)
        setFailure('make-link')
        return
      }
      const code = tailnet ? await bridge.command({ type: 'show-code' }).then(result => result.code, () => null) : null
      if (tailnet && !code) {
        setPairing(null)
        const cancelled = !link || await bridge.connectLink!('cancel').then(() => true, () => false)
        setFailure(cancelled ? 'make-code' : 'cancel-link')
        return
      }
      setPairing({ link, code })
    } finally { setBusy(false) }
  }
  useEffect(() => {
    if (pairing && state?.phones.some(phone => !before.current.some(old => old.clientId === phone.clientId))) setPairing(null)
  }, [state, pairing])
  const close = (): void => {
    if (pairing?.code) void bridge?.command({ type: 'cancel-code' }).catch(() => setFailure('cancel-code'))
    if (pairing?.link) void bridge?.connectLink?.('cancel').catch(() => setFailure('cancel-link'))
    setPairing(null)
  }
  return <div className="connect-pair">
    <Button ref={buttonRef} disabled={disabled || !state?.localHostRunning || !(tailnet || withLink)} onClick={() => void show()}>
      <Plus size={16} aria-hidden="true" />{t`Pair a phone`}
    </Button>
    <p className="tt-paragraph">{withLink ? t`Shows a Connect link to scan. It works once, for five minutes.`
      : tailnet ? t`Shows a code to type. It works once, for five minutes.` : t`Turn on one of the switches above first.`}</p>
    {failure && <p role="alert" className="tt-paragraph">{errors[failure]}</p>}
    {pairing && <PairPhoneDialog pairing={pairing} machine={machine} hostName={hostName} busy={busy} onClose={close} onNew={() => void show()} />}
  </div>
}

function PairPhoneDialog({ pairing, machine, hostName, busy, onClose, onNew }: {
  pairing: Pairing; machine: string; hostName: string | undefined; busy: boolean; onClose: () => void; onNew: () => void
}): ReactNode {
  const { t } = useLingui()
  const { link, code } = pairing
  const words = link ? {
    intro: t`Scan this with Sotto on your iPhone: Add computer › Scan code.`,
    label: t`Connect link`,
    instructions: <Trans>Or, on your tailnet, enter <b className="phones-mono">{machine}</b> and this code:</Trans>,
    expired: t`This link expired. Nothing was paired with it.`,
    renew: t`Make a new link`,
    cancel: t`Cancel link`,
  } : {
    intro: t`Type this code on your iPhone after its name.`,
    label: t`Pairing code`,
    instructions: <Trans>On your iPhone, tap <b>Add computer</b>, then enter <b className="phones-mono">{machine}</b> and this code:</Trans>,
    expired: t`This code expired. Nothing was paired with it.`,
    renew: t`Make a new code`,
    cancel: t`Cancel code`,
  }
  const [now, setNow] = useState(Date.now)
  const [copied, setCopied] = useState<'idle' | 'copied' | 'failed'>('idle')
  useEffect(() => {
    setCopied('idle')
    setNow(Date.now())
    const tick = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(tick)
  }, [pairing])
  useEffect(() => {
    if (copied !== 'copied') return
    const timer = setTimeout(() => setCopied('idle'), 1500)
    return () => clearTimeout(timer)
  }, [copied])
  const { text: expires, fraction } = countdown((link ?? code!).expiresAt, now)
  const spelled = code?.code.split('').join(' ')
  return <HostsModal className="connect-dialog" title={hostName ? t`Pair a phone with ${hostName}` : t`Pair a phone with this computer`} onClose={onClose} footer={null}>
    <Button className="connect-close" variant="ghost" iconOnly aria-label={t`Close`} onClick={onClose}><X size={16} /></Button>
    <p className="tt-paragraph">{words.intro}</p>
    <div className="connect-link" role="group" aria-label={words.label}>
      {fraction > 0 ? <>
        <div className="connect-link__top">
          {link && <ConnectQr link={link.link} />}
          <div className="connect-link__how">
            {link && <p className="tt-paragraph"><Trans>On your iPhone, open Sotto, tap <b>Add computer</b>, then <b>Scan code</b>.</Trans></p>}
            {code ? <>
              <p className="tt-paragraph">{words.instructions}</p>
              <span className="phones-code__value" aria-hidden="true">{code.code.slice(0, 4)}<i />{code.code.slice(4)}</span>
              <span className="tt-visually-hidden"><Trans>Pairing code {spelled}</Trans></span>
            </> : <p className="tt-paragraph">{hostName ? <Trans>Typing a code instead needs Let phones reach {hostName}.</Trans>
              : <Trans>Typing a code instead needs Let phones connect.</Trans>}</p>}
          </div>
        </div>
        <span className="phones-count">
          <span className="phones-count__bar" aria-hidden="true"><i style={{ width: `${fraction * 100}%` }} /></span>
          <span><Trans>Works once. Expires in <b>{expires}</b></Trans></span>
        </span>
        {link && <span className="connect-link__text phones-mono">{link.link}</span>}
        {copied === 'failed' && <p role="alert" className="tt-paragraph">{t`The link could not be copied. Select it and copy it instead.`}</p>}
      </> : <p className="tt-paragraph" role="status">{words.expired}</p>}
      <div className="connect-link__actions">
        {link && fraction > 0 && <Button variant="ghost" disabled={busy} onClick={() => void writeClipboard(link.link).then(() => setCopied('copied'), () => setCopied('failed'))}>
          {copied === 'copied' ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}{copied === 'copied' ? t`Copied` : t`Copy link`}
        </Button>}
        <Button variant={fraction ? 'ghost' : 'primary'} aria-disabled={busy} onClick={onNew}><RefreshCw size={16} aria-hidden="true" />{words.renew}</Button>
        <Button variant="ghost" disabled={busy} onClick={onClose}>{fraction ? words.cancel : t`Cancel`}</Button>
      </div>
    </div>
  </HostsModal>
}
