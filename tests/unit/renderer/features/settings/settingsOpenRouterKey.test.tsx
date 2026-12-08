// @vitest-environment jsdom
import { deferred, baseProps, selectCategory } from '../../../../fixtures/renderer/settingsViewHarness'
import React from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { SettingsView } from '../../../../../src/renderer/src/features/settings/SettingsView'
import { TRANSCRIPTION_PRIVACY_NOTICE, type OpenRouterKeyCheck } from '../../../../../src/shared/contracts'
import { DEFAULT_SETTINGS } from '../../../../../src/shared/settings'

const cleanupPanel = (): HTMLElement => document.querySelector('#settings-formatting') as HTMLElement
const keyInput = (): HTMLElement => within(cleanupPanel()).getByLabelText('OpenRouter API key')
const verifyButton = (name = 'Verify key'): HTMLElement => within(cleanupPanel()).getByRole('button', { name })

describe('SettingsView', () => {
  it('retains the credential draft and in-flight verification across category navigation', async () => {
    const user = userEvent.setup()
    const pending = deferred<boolean>()
    const check = vi.fn(async () => ({ ok: true as const }))
    const update = vi.fn(() => pending.promise)
    render(<SettingsView {...baseProps({ onUpdateSettings: update, onCheckOpenRouterKey: check })} />)
    await selectCategory('Cleanup')
    const draft = crypto.randomUUID()
    fireEvent.change(keyInput(), { target: { value: draft } })
    await user.click(verifyButton())
    await selectCategory('Dictation')
    await selectCategory('Cleanup')
    expect(keyInput()).toHaveValue(draft)
    expect(verifyButton('Verifying...')).toBeDisabled()
    expect(update).toHaveBeenCalledOnce()
    expect(check).not.toHaveBeenCalled()
    await selectCategory('Dictation')
    pending.resolve(true)
    await waitFor(() => expect(check).toHaveBeenCalledOnce())
    await selectCategory('Cleanup')
    expect(within(cleanupPanel()).getByText('Key verified.')).toBeVisible()
    expect(verifyButton()).toBeEnabled()
  })

  it('puts the OpenRouter key field in Cleanup, right under AI formatting', async () => {
    const { container } = render(<SettingsView {...baseProps()} />)
    await selectCategory('Cleanup')
    const section = cleanupPanel()
    expect(within(section).getByLabelText('OpenRouter API key')).toHaveAttribute('type', 'password')
    expect(within(section).getByRole('button', { name: 'Verify key' })).toBeVisible()
    // The toggle it depends on comes immediately before it, ahead of the personal dictionary.
    const rowLabels = [...section.querySelectorAll('.tt-field__label, .tt-toggle strong')].map(node => node.textContent)
    expect(rowLabels.indexOf('OpenRouter API key')).toBe(rowLabels.indexOf('AI formatting') + 1)
    expect(rowLabels.indexOf('Personal dictionary')).toBeGreaterThan(rowLabels.indexOf('OpenRouter API key'))
    expect(within(container.querySelector('#settings-transcription') as HTMLElement).queryByLabelText('OpenRouter API key')).toBeNull()
  })

  it('shows the Parakeet model statement in Transcription without a key field', async () => {
    const { container } = render(<SettingsView {...baseProps()} />)
    await selectCategory('Dictation')
    const section = container.querySelector('#settings-transcription') as HTMLElement
    expect(within(section).getByRole('heading', { name: 'Parakeet v3' })).toBeVisible()
    expect(within(section).getByText(TRANSCRIPTION_PRIVACY_NOTICE)).toBeVisible()
    expect(within(section).queryByLabelText('OpenRouter API key')).toBeNull()
    expect(within(section).getByText('Ready.')).toBeVisible()
  })

  it('shows every OpenRouter verification result message', async () => {
    const user = userEvent.setup()
    // Interleave duplicate messages ('network' and 'timeout') so each check must produce a new visible message.
    const cases: readonly (readonly [OpenRouterKeyCheck, string])[] = [
      [{ ok: true }, 'Key verified.'],
      [{ ok: false, reason: 'unauthorized' }, 'OpenRouter rejected this key.'],
      [{ ok: false, reason: 'unconfigured' }, 'Enter your OpenRouter API key first.'],
      [{ ok: false, reason: 'unreadable' }, 'Sotto could not read the saved key. Enter it again.'],
      [{ ok: false, reason: 'network' }, 'Could not reach OpenRouter.'],
      [{ ok: false, reason: 'http' }, 'OpenRouter returned an error.'],
      [{ ok: false, reason: 'timeout' }, 'Could not reach OpenRouter.'],
    ]
    let nextResult: OpenRouterKeyCheck = { ok: true }
    const check = vi.fn(async (): Promise<OpenRouterKeyCheck> => nextResult)
    render(<SettingsView {...baseProps({ onCheckOpenRouterKey: check })} />)
    await selectCategory('Cleanup')
    for (const [index, [result, message]] of cases.entries()) {
      nextResult = result
      await user.click(verifyButton())
      await waitFor(() => expect(check).toHaveBeenCalledTimes(index + 1))
      await waitFor(() => expect(verifyButton()).toBeEnabled())
      expect(within(cleanupPanel()).getByText(message), JSON.stringify(result)).toBeVisible()
    }
  })

  it('awaits draft persistence before checking', async () => {
    const user = userEvent.setup()
    const pending = deferred<boolean>()
    const update = vi.fn(() => pending.promise)
    const check = vi.fn(async () => ({ ok: true as const }))
    render(<SettingsView {...baseProps({ onUpdateSettings: update, onCheckOpenRouterKey: check })} />)
    await selectCategory('Cleanup')
    // A generated inert value exercises credential plumbing without storing any key in a fixture.
    fireEvent.change(keyInput(), { target: { value: crypto.randomUUID() } })
    await user.click(verifyButton())
    expect(update).toHaveBeenCalledOnce()
    expect(check).not.toHaveBeenCalled()
    pending.resolve(true)
    expect(await within(cleanupPanel()).findByText('Key verified.')).toBeVisible()
    expect(check).toHaveBeenCalledOnce()
  })

  it('keeps the saved placeholder through verification and credential replacement', async () => {
    const user = userEvent.setup()
    const update = vi.fn(async () => true)
    const stored = 'Saved in your operating system credential store'
    render(<SettingsView {...baseProps({ settings: { ...DEFAULT_SETTINGS, llmApiKey: stored }, onUpdateSettings: update })} />)
    await selectCategory('Cleanup')
    // The saved key shows as a state, never as the placeholder sentence itself.
    expect(keyInput()).toHaveValue('')
    expect(keyInput()).toHaveAttribute('placeholder', 'Key saved')
    await user.click(verifyButton())
    expect(await within(cleanupPanel()).findByText('Key verified.')).toBeVisible()
    expect(update).not.toHaveBeenCalled()
    await user.clear(keyInput())
    fireEvent.change(keyInput(), { target: { value: crypto.randomUUID() } })
    await user.click(verifyButton())
    expect(await within(cleanupPanel()).findByText('Key verified.')).toBeVisible()
    expect(keyInput()).toHaveAttribute('placeholder', 'Key saved')
  })

  it('preserves newer typing and suppresses a stale verification result during a save', async () => {
    const user = userEvent.setup()
    const pending = deferred<boolean>()
    const check = vi.fn(async () => ({ ok: true as const }))
    const props = baseProps({ onUpdateSettings: vi.fn(() => pending.promise), onCheckOpenRouterKey: check })
    const rendered = render(<SettingsView {...props} />)
    await selectCategory('Cleanup')
    const input = keyInput()
    fireEvent.change(input, { target: { value: crypto.randomUUID() } })
    await user.click(verifyButton())
    await user.clear(input)
    const newer = crypto.randomUUID()
    fireEvent.change(input, { target: { value: newer } })
    rendered.rerender(<SettingsView {...props} settings={{ ...props.settings, llmApiKey: 'Saved in your operating system credential store' }} />)
    pending.resolve(true)
    await waitFor(() => expect(verifyButton()).toBeEnabled())
    expect((input as HTMLInputElement).value === newer).toBe(true)
    expect(check).not.toHaveBeenCalled()
  })

  it('does not verify a draft that failed to save', async () => {
    const user = userEvent.setup()
    const check = vi.fn(async () => ({ ok: true as const }))
    render(<SettingsView {...baseProps({ onUpdateSettings: vi.fn(async () => false), onCheckOpenRouterKey: check })} />)
    await selectCategory('Cleanup')
    fireEvent.change(keyInput(), { target: { value: crypto.randomUUID() } })
    await user.click(verifyButton())
    expect(await within(cleanupPanel()).findByText('The API key could not be saved.')).toBeVisible()
    expect(check).not.toHaveBeenCalled()
  })
})

it('explains a failed secure key migration beside the Settings key field until a key is saved', () => {
  const props = baseProps({ openRouterKeyMigrationFailed: true })
  const view = render(<SettingsView {...props} />)
  expect(screen.getByText('The OpenRouter key could not be stored securely. Enter it again.')).toBeInTheDocument()
  view.rerender(<SettingsView {...props} settings={{ ...DEFAULT_SETTINGS, llmApiKey: 'Saved in your operating system credential store' }} />)
  expect(screen.queryByText('The OpenRouter key could not be stored securely. Enter it again.')).not.toBeInTheDocument()
})
