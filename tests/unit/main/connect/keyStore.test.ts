// @vitest-environment node
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { desktopConnectKeyStore, hostConnectKeyStore } from '../../../../src/main/connect/keyStore'
import { connectPublicKey, relayIdOf, type ConnectKey } from '../../../../src/main/connect/keys'
import { testCredentials } from '../../../fixtures/testCredentials'

let directory: string
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'sotto-connect-key-')) })
afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

// Keep private bytes out of assertion failures.
function expectSameKey(actual: ConnectKey | null, expected: ConnectKey): void {
  expect(actual?.signingPrivateKey.equals(expected.signingPrivateKey)).toBe(true)
  expect(actual?.handshakePrivateKey.equals(expected.handshakePrivateKey)).toBe(true)
}

it.each(['desktop', 'host'])('makes the %s key on first switch-on and keeps it and its relay ID across off and on', async kind => {
  const open = async () => kind === 'desktop'
    ? desktopConnectKeyStore(await testCredentials(directory, { mode: 'xor' }))
    : hostConnectKeyStore(directory)
  const store = await open()
  expect(await store.read() === null).toBe(true)
  const key = await store.ensure()
  const relayId = relayIdOf(connectPublicKey(key).signingPublicKey)
  expectSameKey(await store.read(), key)
  expectSameKey(await store.ensure(), key)

  const reopened = await open()
  const kept = await reopened.ensure()
  expectSameKey(kept, key)
  expect(relayIdOf(connectPublicKey(kept).signingPublicKey)).toEqual(relayId)
  if (kind === 'host' && process.platform !== 'win32') {
    expect((await stat(join(directory, 'connect-key.json'))).mode & 0o777).toBe(0o600)
  }
})

it('seals both private halves under the host key file and reads them back with the same secret', async () => {
  const secret = randomBytes(32).toString('base64')
  const key = await hostConnectKeyStore(directory, secret).ensure()
  const path = join(directory, 'connect-key.json')
  const contents = await readFile(path)
  for (const half of [key.signingPrivateKey, key.handshakePrivateKey]) {
    expect(contents.includes(half)).toBe(false)
    expect(contents.includes(half.toString('base64'))).toBe(false)
  }
  if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600)
  expectSameKey(await hostConnectKeyStore(directory, secret).read(), key)
})
