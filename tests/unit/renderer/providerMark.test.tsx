// @vitest-environment jsdom
import React from 'react'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { ProviderMark } from '../../../src/renderer/src/agents/ProviderMark'

afterEach(cleanup)

describe('ProviderMark', () => {
  it('draws the Muse product squiggle rather than an initial or the SDK documentation badge', () => {
    const { container } = render(<ProviderMark provider="muse" name="Muse" size={21} />)
    const svg = container.querySelector('svg[data-provider="muse"]')!
    expect(svg).toHaveAttribute('viewBox', '0 0 100 100')
    expect(svg).toHaveAttribute('aria-hidden', 'true')
    expect(svg.querySelector('path')?.getAttribute('d')).toMatch(/^M24\.6257 16\.1214C28\.2365/)
    expect(container.querySelector('.provider-mark--initial')).toBeNull()
    expect(svg.querySelector('rect')).toBeNull()
  })
  it("draws Devin's devin.ai product mark as one path in a box cropped to it", () => {
    // The owner chose the devin.ai header mark over the Devin app's session icon; the box and the path's opening
    // move are what tell the two apart, so a swap back to the older art fails here rather than in a screenshot.
    const { container } = render(<ProviderMark provider="devin" name="Devin" size={18} />)
    const svg = container.querySelector('svg.provider-mark[data-provider="devin"]')
    expect(svg).not.toBeNull()
    expect(svg).toHaveAttribute('viewBox', '48 48 330 330')
    expect(svg).toHaveAttribute('width', '18')
    expect(svg).toHaveAttribute('aria-hidden', 'true')
    const paths = svg!.querySelectorAll('path')
    expect(paths).toHaveLength(1)
    expect(paths[0]!.getAttribute('d')).toMatch(/^M70 159\.333V91\.3471/)
    expect(container.querySelector('.provider-mark--initial')).toBeNull()
  })
  it('falls back to the initial for a provider without a mark', () => {
    const { container } = render(<ProviderMark provider={undefined} name="other client" />)
    expect(container.querySelector('svg')).toBeNull()
    expect(container.querySelector('.provider-mark--initial')).toHaveTextContent('O')
  })
  it.each(['hermes', undefined] as const)('draws the Nous girl for Hermes with provider id %s', provider => {
    const { container } = render(<ProviderMark provider={provider} name="Hermes" size={13} />)
    const mark = container.querySelector('[data-provider="hermes"]')!
    expect(mark).toHaveClass('provider-mark--hermes')
    expect(mark.querySelector('.provider-mark__on-light')).toHaveAttribute('src', expect.stringContaining('hermes-black.png'))
    expect(mark.querySelector('.provider-mark__on-dark')).toHaveAttribute('src', expect.stringContaining('hermes-white.png'))
    expect(container.querySelector('.provider-mark--initial')).toBeNull()
  })
})
