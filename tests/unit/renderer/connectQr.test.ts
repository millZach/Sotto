import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import vectors from '../../fixtures/connect/link-vectors.json'
import { connectQr } from '../../../src/renderer/src/features/settings/connectQr'

it('encodes the published Connect link as a version 10-L byte-mode QR code', () => {
  // Independent vector from qrcode-terminal's QRCode, makeImpl(false, 0). Hash all 57 rows, no border.
  const rows = connectQr(vectors.links[0]!.text).map(row => row.join(''))
  expect(createHash('sha256').update(rows.join('\n')).digest('hex')).toBe('15a0880b64d2decd62928569309fb797cc895c2bcc72add0ac926bc99b9b430d')
})
