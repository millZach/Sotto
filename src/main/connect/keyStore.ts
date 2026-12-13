import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { HostCredentialEncryption } from '../../host/credentials'
import type { AgentCredentials } from '../agents/credentials'
import { AtomicJsonStore, hasErrorCode } from '../storage/atomicJsonStore'
import { ConnectKeyError, makeConnectKey, parseConnectKey, serializeConnectKey, type ConnectKey } from './keys'

/** Switching Connect off leaves the computer's key and its phones' pairings intact (ADR-0224). */
export interface ConnectKeyStore {
  read(): Promise<ConnectKey | null>
  ensure(): Promise<ConnectKey>
}

function keyStore(load: () => Promise<string | null>, save: (text: string) => Promise<void>): ConnectKeyStore {
  async function read(): Promise<ConnectKey | null> {
    const text = await load()
    return text === null ? null : parseConnectKey(text)
  }
  return {
    read,
    async ensure() {
      const saved = await read()
      if (saved) return saved
      const key = makeConnectKey()
      await save(serializeConnectKey(key))
      return key
    },
  }
}

const SLOT = 'connect-key'

export function desktopConnectKeyStore(credentials: Pick<AgentCredentials, 'has' | 'get' | 'set'>): ConnectKeyStore {
  return keyStore(
    async () => credentials.has(SLOT) ? credentials.get(SLOT) : null,
    text => credentials.set(SLOT, text),
  )
}

const sealedKeySchema = z.object({ sealed: z.base64() }).strict()

export function hostConnectKeyStore(directory: string, keyFileSecret?: string): ConnectKeyStore {
  const path = join(directory, 'connect-key.json')
  const encryption = new HostCredentialEncryption(keyFileSecret)
  const file = new AtomicJsonStore<unknown>(path, value => value, () => undefined)

  // Like paired-clients.json, write atomically with mode 0600 but never recover an unreadable identity as missing.
  return keyStore(async () => {
    let text: string
    try { text = await readFile(path, 'utf8') }
    catch (error) {
      if (hasErrorCode(error, 'ENOENT')) return null
      throw error
    }
    if (!encryption.isEncryptionAvailable()) return text
    try {
      const { sealed } = sealedKeySchema.parse(JSON.parse(text))
      return encryption.decryptString(Buffer.from(sealed, 'base64'))
    } catch {
      throw new ConnectKeyError('The saved Connect key could not be unlocked. Supply the original host key file.')
    }
  }, text => encryption.isEncryptionAvailable()
    ? file.write({ sealed: encryption.encryptString(text).toString('base64') })
    : file.writeSerialized(text))
}
