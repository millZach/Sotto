// @vitest-environment jsdom
import React from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { platformCopy } from '../../../../src/renderer/src/platformCopy'
import {
  WidgetApp,
  formatElapsedTime
} from '../../../../src/renderer/src/widget/WidgetApp'
import {
  MICROPHONE_NOT_SET_UP_DETAIL,
  SPEECH_MODEL_NOT_READY_DETAIL,
  TRANSCRIPTION_ERROR_DETAIL,
  TRANSCRIPTION_KEPT_DETAIL,
  type WidgetErrorCode,
} from '../../../../src/shared/dictation'
import { setupWidgetTests, snapshot, win32Copy } from '../../../fixtures/renderer/widgetHarness'

setupWidgetTests()

describe('WidgetApp', () => {
  it('shows cancellable startup and waits only for an actual permission prompt', () => {
    const onCancel = vi.fn()
    const { rerender } = render(<WidgetApp platform="darwin" now={0}
      onCancel={onCancel}
      snapshot={snapshot({ status: 'requesting-permission', sessionId: 'starting', cancellable: true, escapeClaimed: true })} />)
    expect(screen.queryByText('Waiting for microphone')).toBeNull()
    expect(screen.getByText('Connecting to your microphone.')).toBeVisible()
    expect(screen.queryByTestId('widget-sliver')).toBeNull()
    expect(screen.queryByText('Click to dictate')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel dictation' }))
    expect(onCancel).toHaveBeenCalledOnce()
    rerender(<WidgetApp platform="darwin" now={0}
      onCancel={onCancel}
      snapshot={snapshot({ status: 'requesting-permission', sessionId: 'starting', cancellable: true, escapeClaimed: true, permissionPending: true })} />)
    expect(screen.getByText('Waiting for microphone')).toBeVisible()
    expect(screen.queryByTestId('widget-sliver')).toBeNull()
    expect(screen.getByRole('button', { name: 'Cancel dictation' })).toBeVisible()
  })

  it('directs Linux clipboard failure to Dictate without suggesting the stale selection can be pasted', () => {
    const { container } = render(<WidgetApp platform="linux" now={0}
      snapshot={snapshot({ status: 'error', sessionId: 'fallback', code: 'DESKTOP_CLIPBOARD_UNAVAILABLE' })} />)
    expect(screen.getByText('Text kept in Sotto')).toBeVisible()
    expect(screen.getByText('Text kept in Sotto')).toHaveAttribute('title', 'The desktop clipboard could not be updated. Open Sotto, then Dictate. Use Copy text or select the text there.')
    expect(container).not.toHaveTextContent('Super+V')
    expect(container).not.toHaveTextContent('Copied — paste manually')
  })

  it('names the Linux compositor binding instead of the saved global shortcut', () => {
    const { container } = render(
      <WidgetApp snapshot={snapshot({ status: 'idle', shortcut: 'Ctrl+Shift+Space' })} platform="linux" now={0} />,
    )
    expect(screen.getByText('F9 to talk')).toBeInTheDocument()
    expect(container).not.toHaveTextContent('Ctrl+Shift+Space')
  })

  it('says only that the audio is never saved while OpenRouter transcribes (ADR-0160)', () => {
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      render(
        <WidgetApp
          snapshot={snapshot({ status: 'processing', sessionId: `${platform}-cloud`, startedAt: 0, stage: 'transcribing', progress: 0.5, cancellable: true, cloud: true })}
          platform={platform}
          now={0}
        />,
      )
      expect(screen.getByText('Transcribing')).toHaveAttribute('title', 'Audio is never saved')
      cleanup()
    }
  })

  it('says the recording is transcribed on this computer at every processing stage, on both platforms', () => {
    // ADR-0071: dictation transcribes on this computer, never saved, at every stage before delivery.
    const cases = [
      ['preparing-audio', 'Preparing audio'],
      ['loading-model', 'Starting the speech model'],
      ['transcribing', 'Transcribing'],
      ['delivering-output', 'Delivering text'],
    ] as const
    for (const platform of ['win32', 'darwin'] as const) {
      for (const [stage, label] of cases) {
        render(
          <WidgetApp
            snapshot={snapshot({ status: 'processing', sessionId: `${platform}-${stage}`, startedAt: 0, stage, progress: 0.5, cancellable: true })}
            platform={platform}
            now={0}
          />,
        )
        expect(screen.getByText(label)).toHaveAttribute('title', 'Transcribed on this computer, never saved')
        cleanup()
      }
    }
  })

  it('renders the macOS copy row and glyph shortcut on darwin', () => {
    const macCopy = platformCopy('darwin')
    const { rerender } = render(
      <WidgetApp
        snapshot={snapshot({ status: 'idle', shortcut: 'Control+Shift+Space' })}
        platform="darwin"
        now={0}
      />,
    )
    expect(screen.getByText('⌃+⇧+Space')).toBeInTheDocument()

    rerender(
      <WidgetApp
        snapshot={snapshot({ status: 'requesting-permission', sessionId: 'permission', permissionPending: true, cancellable: true })}
        platform="darwin"
        now={0}
      />,
    )
    expect(screen.getByText('Waiting for microphone')).toHaveAttribute('title', macCopy.widgetPermissionPromptDetail)

    rerender(
      <WidgetApp
        snapshot={snapshot({ status: 'processing', sessionId: 'work', startedAt: 0, stage: 'transcribing', progress: 0.5, cancellable: true })}
        platform="darwin"
        now={0}
      />,
    )
    expect(screen.getByText('Transcribing')).toHaveAttribute('title', macCopy.widgetProcessingDetail)

    rerender(
      <WidgetApp
        snapshot={snapshot({ status: 'error', sessionId: 'failed', code: 'MIC_PERMISSION_DENIED' })}
        platform="darwin"
        now={0}
      />,
    )
    expect(screen.getByText('Microphone blocked')).toHaveAttribute('title', macCopy.widgetMicrophoneBlockedDetail)
  })

  it('renders idle, permission, listening, success, and cancelled without private content', () => {
    const privateFields = { text: 'private transcript', audio: [0.25], message: 'raw failure' }
    const { rerender, container } = render(
      <WidgetApp snapshot={snapshot({ status: 'idle', ...privateFields })} platform="win32" now={15_340} />,
    )
    expect(screen.getByTestId('widget-sliver')).toBeInTheDocument()
    expect(screen.getByText('Ctrl+Shift+Space')).toBeInTheDocument()
    expect(screen.getByText('Click to dictate')).toBeInTheDocument()

    rerender(
      <WidgetApp
        snapshot={snapshot({
          status: 'requesting-permission', sessionId: 'permission', permissionPending: true, cancellable: true, ...privateFields,
        })}
        platform="win32" now={15_340}
      />,
    )
    expect(screen.getByText('Waiting for microphone')).toBeVisible()
    expect(screen.getByText('Waiting for microphone')).toHaveAttribute(
      'title',
      win32Copy.widgetPermissionPromptDetail,
    )

    rerender(
      <WidgetApp
        snapshot={snapshot({
          status: 'listening', sessionId: 'listening', startedAt: 3_000, speaking: true,
          cancellable: true, ...privateFields,
        })}
        platform="win32" now={15_340}
      />,
    )
    expect(screen.getByText('00:12')).toBeVisible()
    expect(screen.getByTestId('listening-bars')).toBeInTheDocument()

    rerender(
      <WidgetApp
        snapshot={snapshot({ status: 'success', sessionId: 'success', output: 'pasted', ...privateFields })}
        platform="win32" now={15_340}
      />,
    )
    expect(screen.getByText('Pasted')).toBeVisible()

    rerender(
      <WidgetApp
        snapshot={snapshot({ status: 'success', sessionId: 'success', output: 'copied', ...privateFields })}
        platform="win32" now={15_340}
      />,
    )
    expect(screen.getByText('Copied — paste manually')).toBeVisible()

    rerender(
      <WidgetApp
        snapshot={snapshot({ status: 'cancelled', sessionId: 'cancelled', ...privateFields })}
        platform="win32" now={15_340}
      />,
    )
    expect(screen.getByText('Cancelled')).toBeVisible()
    expect(container).not.toHaveTextContent('private transcript')
    expect(container).not.toHaveTextContent('raw failure')
    expect(container.innerHTML).not.toContain('0.25')
  })

  it.each([
    ['preparing-audio', 'Preparing audio'],
    ['loading-model', 'Starting the speech model'],
    ['transcribing', 'Transcribing'],
    ['delivering-output', 'Delivering text'],
  ] as const)('renders the %s processing stage with bounded progress', (stage, label) => {
    render(
      <WidgetApp
        snapshot={snapshot({
          status: 'processing', sessionId: 'processing', startedAt: 1_000,
          stage, progress: 0.428, cancellable: true,
        })}
        platform="win32" now={4_000}
      />,
    )
    expect(screen.getByText(label)).toBeVisible()
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '43')
    expect(screen.getByTestId('processing-orbit')).toBeInTheDocument()
    expect(screen.queryByTestId('listening-bars')).not.toBeInTheDocument()
  })

  it.each<[WidgetErrorCode, string, string]>([
    ['MIC_PERMISSION_DENIED', 'Microphone blocked', win32Copy.widgetMicrophoneBlockedDetail],
    ['MIC_DEVICE_NOT_FOUND', 'No microphone found', 'Connect a microphone and try again.'],
    ['MIC_START_FAILED', 'Microphone unavailable', 'Check the selected microphone and try again.'],
    ['MIC_NOT_SET_UP', 'No microphone set up', MICROPHONE_NOT_SET_UP_DETAIL],
    ['SPEECH_MODEL_NOT_READY', 'Model not ready', SPEECH_MODEL_NOT_READY_DETAIL],
    ['RECORDING_FAILED', 'Recording stopped', 'Check your microphone and try again.'],
    ['NO_SPEECH', 'No speech detected', 'Speak closer to the microphone and try again.'],
    ['TRANSCRIPTION_MODEL_NOT_READY', 'Model not ready', TRANSCRIPTION_ERROR_DETAIL.TRANSCRIPTION_MODEL_NOT_READY],
    ['TRANSCRIPTION_FAILED', 'Couldn’t transcribe', TRANSCRIPTION_ERROR_DETAIL.TRANSCRIPTION_FAILED],
    ['OUTPUT_UNAVAILABLE', 'Output unavailable', 'Open Sotto and try again.'],
    ['OUTPUT_FAILED', 'Couldn’t copy text', 'Try again from the Sotto app.'],
    ['HISTORY_FAILED', 'Saved to clipboard', 'Local history was not updated.'],
    ['SETTINGS_UNAVAILABLE', 'Settings unavailable', 'Open Sotto to restore settings.'],
  ])('maps %s to finite safe recovery copy', (code, title, recovery) => {
    const privateFields = { message: 'C:\\Users\\private\\raw-model-error' }
    const { container } = render(
      <WidgetApp
        snapshot={snapshot({
          status: 'error', sessionId: 'error', code,
          ...privateFields,
        })}
        platform="win32" now={0}
      />,
    )
    expect(screen.getByText(title)).toBeVisible()
    expect(screen.getByText(title)).toHaveAttribute('title', recovery)
    expect(container).not.toHaveTextContent('raw-model-error')
    // An error stays until it is dismissed, so its one control is Dismiss.
    expect(screen.queryAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual(['Dismiss'])
  })

  it('makes the pill Try again for a kept recording and keeps what went wrong in its tooltip', () => {
    const onRetry = vi.fn()
    const onCancel = vi.fn()
    const onDismiss = vi.fn()
    const onStop = vi.fn()
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const { container } = render(
      <WidgetApp
        snapshot={snapshot({ status: 'error', sessionId: 'kept', code: 'TRANSCRIPTION_FAILED', kept: true })}
        platform="win32" now={0}
        onRetry={onRetry} onCancel={onCancel} onDismiss={onDismiss} onStop={onStop}
      />,
    )
    const label = screen.getByText('Click to try again')
    expect(label).toBeVisible()
    expect(label).toHaveAttribute('title', `Couldn’t transcribe. ${TRANSCRIPTION_KEPT_DETAIL.TRANSCRIPTION_FAILED}`)

    fireEvent.click(container.querySelector('.widget-capsule')!)
    expect(onRetry).toHaveBeenCalledOnce()
    expect(onStop).not.toHaveBeenCalled()

    // A click in the first half second was aimed at the esc this × replaced.
    now.mockReturnValue(1_300)
    fireEvent.click(screen.getByRole('button', { name: 'Discard recording' }))
    expect(onDismiss).not.toHaveBeenCalled()

    // Discarding is its own command; cancel is only for work in progress.
    now.mockReturnValue(2_000)
    fireEvent.click(screen.getByRole('button', { name: 'Discard recording' }))
    expect(onDismiss).toHaveBeenCalledOnce()
    expect(onCancel).not.toHaveBeenCalled()
    expect(onRetry).toHaveBeenCalledOnce()
    now.mockRestore()
  })

  it.each(['TRANSCRIPTION_FAILED', 'TRANSCRIPTION_MODEL_NOT_READY'] as const)('always says Failed again · retry when Try again on %s failed too', (code) => {
    const onRetry = vi.fn()
    const { container } = render(
      <WidgetApp
        snapshot={snapshot({ status: 'error', sessionId: 'again', code, kept: true, retried: true })}
        platform="win32" now={0} onRetry={onRetry}
      />,
    )
    expect(screen.getByText('Failed again · retry')).toHaveAttribute('title', expect.stringMatching(/^Try again failed too\. /))
    fireEvent.click(container.querySelector('.widget-capsule')!)
    expect(onRetry).toHaveBeenCalledOnce()
  })

  it('dismisses an error that keeps nothing when the pill is clicked', () => {
    const onRetry = vi.fn()
    const onDismiss = vi.fn()
    const { container } = render(
      <WidgetApp
        snapshot={snapshot({ status: 'error', sessionId: 'plain', code: 'NO_SPEECH' })}
        platform="win32" now={0}
        onRetry={onRetry} onDismiss={onDismiss}
      />,
    )
    fireEvent.click(container.querySelector('.widget-capsule')!)
    expect(onDismiss).toHaveBeenCalledOnce()
    expect(onRetry).not.toHaveBeenCalled()
  })

  it('exposes only semantic non-focusing stop and cancel actions in allowed states', () => {
    const onStop = vi.fn()
    const onCancel = vi.fn()
    const { rerender } = render(
      <WidgetApp
        snapshot={snapshot({
          status: 'listening', sessionId: 'listening', startedAt: 0, speaking: true,
          cancellable: true,
        })}
        platform="linux" now={1_000}
        onStop={onStop}
        onCancel={onCancel}
      />,
    )
    const stop = screen.getByRole('button', { name: 'Stop dictation' })
    const cancel = screen.getByRole('button', { name: 'Cancel dictation' })
    expect(stop).toHaveAttribute('tabindex', '-1')
    expect(cancel).toHaveAttribute('tabindex', '-1')
    expect(fireEvent.mouseDown(stop)).toBe(false)
    expect(fireEvent.mouseDown(cancel)).toBe(false)
    fireEvent.click(stop)
    fireEvent.click(cancel)
    expect(onStop).toHaveBeenCalledOnce()
    expect(onCancel).toHaveBeenCalledOnce()

    rerender(
      <WidgetApp
        snapshot={snapshot({
          status: 'processing', sessionId: 'processing', startedAt: 0,
          stage: 'transcribing', progress: 0.5, cancellable: false,
        })}
        platform="win32" now={1_000}
        onStop={onStop}
        onCancel={onCancel}
      />,
    )
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('gates permission and processing cancellation exactly by the snapshot contract', () => {
    const onCancel = vi.fn()
    const { rerender } = render(
      <WidgetApp
        snapshot={snapshot({ status: 'requesting-permission', sessionId: 'permission', permissionPending: true, cancellable: false })}
        platform="linux" now={0}
        onCancel={onCancel}
      />,
    )
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    rerender(
      <WidgetApp
        snapshot={snapshot({ status: 'requesting-permission', sessionId: 'permission', permissionPending: true, cancellable: true })}
        platform="linux" now={0}
        onCancel={onCancel}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Cancel dictation' }))
    expect(onCancel).toHaveBeenCalledOnce()
    expect(screen.queryByRole('button', { name: 'Stop dictation' })).not.toBeInTheDocument()

    rerender(
      <WidgetApp
        snapshot={snapshot({
          status: 'processing', sessionId: 'processing', startedAt: 0,
          stage: 'loading-model', progress: 0.2, cancellable: true,
        })}
        platform="linux" now={0}
        onCancel={onCancel}
      />,
    )
    expect(screen.getByRole('button', { name: 'Cancel dictation' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Stop dictation' })).not.toBeInTheDocument()

    // While main holds Escape, Escape cancels and the pill shows no cancel button.
    // When it could not take the key (another app holds it), the × stays, so a
    // stuck model load can always be cancelled from the pill.
    for (const platform of ['win32', 'darwin'] as const) {
      for (const escapeClaimed of [true, undefined] as const) {
        rerender(
          <WidgetApp
            snapshot={snapshot({
              status: 'processing', sessionId: 'processing', startedAt: 0,
              stage: 'loading-model', progress: 0.2, cancellable: true, escapeClaimed,
            })}
            platform={platform} now={0}
            onCancel={onCancel}
          />,
        )
        const cancel = screen.queryByRole('button', { name: 'Cancel dictation' })
        if (escapeClaimed) expect(cancel).not.toBeInTheDocument()
        else expect(cancel).toBeVisible()
      }
    }
  })

  it('formats elapsed time deterministically and caps it to a two-digit minute display', () => {
    expect(formatElapsedTime(3_000, 15_340)).toBe('00:12')
    expect(formatElapsedTime(5_000, 1_000)).toBe('00:00')
    expect(formatElapsedTime(Number.NaN, 1_000)).toBe('00:00')
    expect(formatElapsedTime(0, 6_600_000)).toBe('99:59')
  })
})
