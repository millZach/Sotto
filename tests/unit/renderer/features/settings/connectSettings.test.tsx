// @vitest-environment jsdom
import React from 'react'
import { act, fireEvent, render, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { SettingsView } from '../../../../../src/renderer/src/features/settings/SettingsView'
import { baseProps, selectCategory } from '../../../../fixtures/renderer/settingsViewHarness'
import { phonesBridgeFixture, phonesState } from '../../../../fixtures/renderer/hostBridges'
import vectors from '../../../../fixtures/connect/link-vectors.json'

const owl = vi.hoisted(() => ({ on: false }))
vi.mock('../../../../../src/renderer/src/state/owlFeature', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../../src/renderer/src/state/owlFeature')>(),
  useOwlFeature: (id: string) => id === 'sotto-connect' && owl.on,
}))
afterEach(() => { vi.unstubAllGlobals(); owl.on = false })

it('keeps the old page outside Owl, then lets a keyboard user set a relay, copy a link and replace it', async () => {
  const user = userEvent.setup()
  const expiresAt = new Date(Date.now() + 300_000).toISOString()
  const links = vectors.links.map(vector => ({ link: vector.text, expiresAt }))
  const connectLink = vi.fn(async (action: string) => action === 'mint' ? links.shift()! : null)
  const phones = phonesBridgeFixture({
    initial: phonesState({ phase: 'on', enabled: true, connectStatus: { state: 'off' } }),
    commands: { connectLink },
    answer: (command, state) => ({ ...state, code: command.type === 'show-code' ? { code: 'K7MX3QPD', expiresAt } : null }),
  })
  const deliverOutput = vi.fn(async () => 'copied')
  vi.stubGlobal('sotto', { phones: phones.bridge, deliverOutput })
  const props = baseProps()
  const settings = { ...props.settings, phoneAccess: true }
  const view = render(<SettingsView {...props} settings={settings} />)
  await selectCategory('Hosts & phones')
  const page = within(document.getElementById('settings-phones')!)
  const label = 'Reach this computer from anywhere'
  expect(page.queryByRole('switch', { name: label })).toBeNull()
  expect(page.getByRole('button', { name: 'Show a pairing code' })).toBeEnabled()
  owl.on = true
  view.rerender(<SettingsView {...props} settings={settings} />)
  await user.click(page.getByRole('switch', { name: label }))
  expect(props.onUpdateSettings).toHaveBeenCalledWith({ connectEnabled: true })
  const enabled = { ...settings, connectEnabled: true }
  view.rerender(<SettingsView {...props} settings={enabled} />)
  act(() => phones.publish({ connectStatus: { state: 'attached' } }))
  expect(page.getByRole('switch', { name: 'Let phones connect' })).toBeChecked()
  expect(page.getByText(/Connected to Sotto’s relay/)).toBeInTheDocument()
  expect(page.getAllByText(/does not stop paired phones/)).toHaveLength(2)
  await user.click(page.getByRole('button', { name: 'Use my own' }))
  const address = page.getByRole('textbox', { name: 'Relay address' })
  expect(address).toHaveFocus()
  const origin = vectors.links[1]!.relay
  fireEvent.change(address, { target: { value: origin } })
  await user.keyboard('{Enter}')
  expect(props.onUpdateSettings).toHaveBeenCalledWith({ connectRelayAddress: origin })
  view.rerender(<SettingsView {...props} settings={{ ...enabled, connectRelayAddress: origin }} />)
  expect(page.getByText(/Pushed alerts still go through Sotto’s relay/)).toBeInTheDocument()
  const pair = page.getByRole('button', { name: 'Pair a phone' })
  pair.focus()
  await user.keyboard('{Enter}')
  expect(connectLink).toHaveBeenCalledWith('mint')
  const dialog = within(await page.findByRole('dialog', { name: 'Pair a phone with this computer' }))
  expect(dialog.getByRole('img', { name: 'Connect link as a QR code' })).toBeInTheDocument()
  expect(dialog.getByText(vectors.links[0]!.text)).toBeInTheDocument()
  expect(dialog.getByText('K7MX3QPD')).toBeInTheDocument()
  expect(dialog.getByText(/^(5:00|4:5\d)$/)).toBeInTheDocument()
  expect(dialog.getByRole('button', { name: 'Close' })).toHaveFocus()
  await user.tab({ shift: true })
  expect(dialog.getByRole('button', { name: 'Cancel link' })).toHaveFocus()
  await user.tab()
  await user.tab()
  expect(dialog.getByRole('button', { name: 'Copy link' })).toHaveFocus()
  await user.keyboard('{Enter}')
  expect(deliverOutput).toHaveBeenCalledWith(expect.objectContaining({ text: vectors.links[0]!.text, autoPaste: false }))
  expect(dialog.getByRole('button', { name: 'Copied' })).toBeInTheDocument()
  await user.keyboard('{Escape}')
  expect(page.queryByRole('dialog')).toBeNull()
  expect(pair).toHaveFocus()
  await user.keyboard('{Enter}')
  expect(await page.findByText(vectors.links[1]!.text)).toBeInTheDocument()
  expect(page.queryByText(vectors.links[0]!.text)).toBeNull()
  await user.click(page.getByRole('button', { name: 'Cancel link' }))
  expect(connectLink.mock.calls).toEqual([['mint'], ['cancel'], ['mint'], ['cancel']])
  links.push({ link: vectors.links[0]!.text, expiresAt })
  await user.click(pair)
  await user.click(await page.findByRole('button', { name: 'Close' }))
  expect(connectLink).toHaveBeenLastCalledWith('cancel')
  connectLink.mockResolvedValueOnce(null)
  await user.click(pair)
  expect(await page.findByRole('group', { name: 'Pairing code' })).toHaveTextContent('K7MX3QPD')
})
